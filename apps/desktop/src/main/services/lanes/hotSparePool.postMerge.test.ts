import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { foldsCase } from "../../../shared/pathCase";
import { createTestDirectoryLink } from "../../../test/symlinks";
import * as gitModule from "../git/git";
import { retryWindowsSyncLock } from "../shared/layers/layerFileIo";
import { createLaneHotSparePool, renameWithWindowsRetry, type SpareDepRoot } from "./hotSparePool";
import { STALE_CLAIM_LOCK_MS } from "./hotSpareFs";
import { createLaneEnvironmentService } from "./laneEnvironmentService";
import * as laneFolderRemoval from "./laneFolderRemoval";

const LANE_ID = "00000001-1111-4111-8111-111111111111";
const COMMAND = ["npm", "ci", "--offline", "--no-audit", "--no-fund"];
const WEB = "apps/web/node_modules";
const DOCS = "docs/node_modules";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-spare-record-")));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

/** Puts a link to the same folder in `elsewhere` in the place of the pool's folder `dir`. */
function redirect(poolRoot: string, dir: string, elsewhere: string): void {
  fs.renameSync(path.join(poolRoot, dir), path.join(poolRoot, `old-${dir}`));
  createTestDirectoryLink(path.join(elsewhere, dir), path.join(poolRoot, dir));
}

/** Runs `work` ten minutes from now. The files are old then: their `ctime` can't be set, so `utimes` doesn't make them old. */
async function tenMinutesLater<T>(work: () => Promise<T>): Promise<T> {
  const now = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + STALE_CLAIM_LOCK_MS * 2);
  try {
    return await work();
  } finally {
    clock.mockRestore();
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) retryWindowsSyncLock(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
});

/** A lane from a spare with npm's packages in the root folder and in `apps/web`. The spare has none for `docs`. */
async function claimedLane() {
  const root = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=DAEX Test", "-c", "user.email=test@daex.dev", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  // Avoid background `update-index --test-untracked-cache` scratch probes racing `afterEach` temp-dir removal on Windows.
  git("config", "core.untrackedCache", "false");
  write(root, ".gitignore", ".ade/\nnode_modules/\n");
  const a = { version: "1.0.0", resolved: "https://r.test/a.tgz", integrity: "sha512-a" };
  for (const dir of ["", `${path.posix.dirname(WEB)}/`, `${path.posix.dirname(DOCS)}/`]) {
    write(root, `${dir}package.json`, { dependencies: { a: "*" } });
    write(root, `${dir}package-lock.json`, { lockfileVersion: 3, packages: { "": { dependencies: { a: "*" } }, "node_modules/a": a } });
    write(root, `${dir}node_modules/a/index.js`, "a");
    // Last, as npm does.
    write(root, `${dir}node_modules/.package-lock.json`, { lockfileVersion: 3, packages: { "node_modules/a": a } });
  }
  git("add", "-A");
  git("commit", "-m", "first");
  // `npm run test` sets some of these, and with them the install always runs.
  for (const key of Object.keys(process.env)) if (/^npm_config_/i.test(key)) vi.stubEnv(key, "");
  vi.stubEnv("HOME", tempDir());

  const events: string[] = [];
  const log = (event: string) => { events.push(event); };
  const logger = { debug: log, info: log, warn: log, error: log } as never;
  const worktreesDir = path.join(root, ".ade", "worktrees");
  const hooks = { freeDisk: async (): Promise<number | null> => null };
  const poolFor = (lanes?: string[] | (() => string[])) => createLaneHotSparePool({
    projectRoot: root, worktreesDir, defaultBaseRef: "main", logger, getFreeDiskBytesFn: () => hooks.freeDisk(), defaultRacyWaitMs: 0,
    ...(lanes ? { listActiveLaneIds: () => new Set(typeof lanes === "function" ? lanes() : lanes) } : {}),
  });
  const pool = poolFor();
  const install = (dir: string): SpareDepRoot => ({ path: dir, npmInstall: { ignoreScripts: false } });
  expect(await pool.warmSpare({ depRootsToClone: [install("node_modules"), install(WEB)] })).toMatchObject({ warmed: true, depRoots: [WEB, "node_modules"] });
  // The spare is an old one.
  const spareManifests = path.join(pool.poolRoot, "manifests");
  for (const name of fs.readdirSync(spareManifests)) fs.utimesSync(path.join(spareManifests, name), new Date(0), new Date(0));
  const lane = { id: LANE_ID, name: "lane", branchRef: "daex/lane", worktreePath: path.join(worktreesDir, "lane") };
  expect(await pool.claimSpare({ laneId: lane.id, branchRef: lane.branchRef, startPoint: "main", targetWorktreePath: lane.worktreePath, branchPreexisted: false })).toMatchObject({ hit: true });
  const service = createLaneEnvironmentService({ projectRoot: root, adeDir: path.join(root, ".ade"), logger, broadcastEvent: () => {}, hotSparePool: pool });
  const record = () => pool.getLaneProvenance(LANE_ID);
  const recycle = async (fallbackRemove: (trashPath: string, options?: { expectedRealPath?: string }) => void = () => {}) => {
    const trashPath = path.join(worktreesDir, ".lane.ade-deleting-12345678");
    // Git may still refresh the lane's index in the background.
    await renameWithWindowsRetry(lane.worktreePath, trashPath);
    fs.rmSync(path.join(root, ".git", "worktrees", "lane"), { recursive: true });
    return pool.recycleOrRemoveTrash({ laneId: LANE_ID, trashPath, fallbackRemove, racyWaitMs: 0 });
  };
  return { root, hooks, pool, poolFor, lane: lane.worktreePath, service, laneInfo: lane as never, events, record, recycle, manifestsDir: path.join(pool.poolRoot, "lane-manifests") };
}

describe("the record of a lane whose setup copies packages itself", () => {
  it("still tells the spare's unused copies from packages someone changed", async () => {
    const { root, pool, lane, record, recycle } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    // The lane is no longer new, so only the manifest says which copies nobody changed.
    pool.endFreshHandoff(LANE_ID);
    fs.writeFileSync(path.join(lane, "node_modules", "a", "index.js"), "mine");
    // At the same time: neither may lose what the other one writes.
    await Promise.all([pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]), pool.dropUnusedInstallCopies(LANE_ID, lane)]);
    expect(fs.existsSync(path.join(lane, ...WEB.split("/")))).toBe(false);
    expect(fs.readFileSync(path.join(lane, "node_modules", "a", "index.js"), "utf8")).toBe("mine");
    expect(record()).toMatchObject({ depRoots: [DOCS], verifiedInstalls: [], unusedInstalls: [] });
    // The copies that are gone don't keep the lane from becoming a spare.
    expect(await recycle()).toMatchObject({ recycled: true, depRoots: [DOCS] });
  });

  it("still lets the spare's packages stand in for npm ci, in this lane and in the next", async () => {
    const { pool, service, laneInfo, events, record, recycle } = await claimedLane();
    const setUp = async () => {
      events.length = 0;
      const progress = await service.initLaneEnvironment(laneInfo, {
        dependencies: [{ command: COMMAND }, { command: COMMAND, cwd: "apps/web" }],
        copyPaths: [{ source: DOCS }],
      }, {});
      return { status: progress.overallStatus, reused: events.filter((event) => event === "lane_env_init.dependency_reused_from_spare").length };
    };
    expect(await setUp()).toEqual({ status: "completed", reused: 2 });
    await vi.waitFor(() => expect(record()?.depRoots).toEqual([WEB, DOCS, "node_modules"]), { timeout: 10_000 });
    expect(record()?.verifiedInstalls?.map((entry) => entry.path).sort()).toEqual([WEB, "node_modules"]);
    pool.endFreshHandoff(LANE_ID);
    expect(await setUp()).toEqual({ status: "completed", reused: 2 });
    expect(await recycle()).toMatchObject({ recycled: true, depRoots: [WEB, DOCS, "node_modules"] });
  });

  it("never says that packages are for a lockfile that came after them", async () => {
    const { root, pool, lane, record } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    write(lane, "apps/web/package-lock.json", { lockfileVersion: 3, packages: {} });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(record()?.depRoots).toEqual([DOCS, "node_modules"]);
    expect(record()?.verifiedInstalls?.map((entry) => entry.path)).toEqual(["node_modules"]);
    // It is still a copy to take away before an install.
    pool.endFreshHandoff(LANE_ID);
    await pool.dropUnusedInstallCopies(LANE_ID, lane, WEB);
    expect(fs.existsSync(path.join(lane, ...WEB.split("/")))).toBe(false);
  });

  it("names the manifest it was written with, also when saving the record fails", async () => {
    const { root, pool, lane, record, recycle, manifestsDir } = await claimedLane();
    const npmInstall = { ignoreScripts: false };
    const manifests = () => fs.readdirSync(manifestsDir).filter((name) => name.endsWith(".dep-manifest.json"));
    pool.endFreshHandoff(LANE_ID);
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    write(lane, `${WEB}/a/index.js`, "not from npm");
    const before = record()!;
    const manifest = fs.readFileSync(path.join(manifestsDir, before.depManifestFile!), "utf8");
    const openSync = fs.openSync;
    const failing = vi.spyOn(fs, "openSync").mockImplementation((file, ...rest) => {
      if (String(file).includes(`${LANE_ID}.meta.json`)) throw new Error("disk full");
      return openSync(file, ...rest);
    });
    await expect(pool.recordLaneDepManifest(LANE_ID, lane, [WEB])).rejects.toThrow("disk full");
    failing.mockRestore();
    expect(record()).toEqual(before);
    expect(fs.readFileSync(path.join(manifestsDir, before.depManifestFile!), "utf8")).toBe(manifest);
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([before.depManifestFile!, `${LANE_ID}.meta.json`].sort());
    // The next one doesn't take the new packages for npm's either.
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall })).toBe(false);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, "node_modules", { npmInstall })).toBe(true);
    expect(manifests()).toEqual([record()!.depManifestFile]);
    // The deleted lane leaves nothing, but another lane's manifest stays.
    const other = "00000002-1111-4111-8111-111111111111.0a1b2c3d.dep-manifest.json";
    for (const name of [`${LANE_ID}.0a1b2c3d.dep-manifest.json`, `${LANE_ID}.0a1b2c3d.dep-manifest.json.writing`, `${LANE_ID}.dep-manifest.json`, other]) write(manifestsDir, name, "{}");
    await recycle();
    expect(fs.readdirSync(manifestsDir)).toEqual([other]);
  });

  it("keeps the manifest that another process gave it right after", async () => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    pool.endFreshHandoff(LANE_ID);
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const [first, theirs] = [record()!.depManifestFile!, `${LANE_ID}.0b0b0b0b.dep-manifest.json`];
    const renameSync = fs.renameSync;
    let isPublished = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renameSync(from, to);
      if (isPublished || !String(to).endsWith(".meta.json")) return;
      isPublished = true;
      const ours = record()!;
      fs.copyFileSync(path.join(manifestsDir, ours.depManifestFile!), path.join(manifestsDir, theirs));
      write(manifestsDir, `${LANE_ID}.meta.json`, { ...ours, depManifestFile: theirs });
    });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(record()?.depManifestFile).toBe(theirs);
    expect(fs.readdirSync(manifestsDir)).toContain(theirs);
    expect(fs.readdirSync(manifestsDir)).not.toContain(first);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall: { ignoreScripts: false } })).toBe(true);
  });

  it("doesn't keep a deleted lane's folder when a program holds one of its files", async () => {
    const { pool, recycle, events, manifestsDir } = await claimedLane();
    const held = `${LANE_ID}.0a0a0a0a.dep-manifest.json`;
    write(manifestsDir, held, "{}");
    const rmSync = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).endsWith(held)) throw Object.assign(new Error("EPERM: in use"), { code: "EPERM" });
      rmSync(target, options);
    });
    pool.stop();
    const fallbackRemove = vi.fn();
    expect(await recycle(fallbackRemove)).toEqual({ recycled: false, reason: "stopped" });
    expect(fallbackRemove).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(manifestsDir)).toEqual([held]);
    expect(events).toContain("lane.hot_spare.lane_file_cleanup_failed");
  });

  it("loses only old manifests that it doesn't name, and none while it can't be read", async () => {
    const { poolFor, record, manifestsDir } = await claimedLane();
    const good = record()!;
    const live = good.depManifestFile!;
    const [old, fresh, meta] = [`${LANE_ID}.0a0a0a0a.dep-manifest.json`, `${LANE_ID}.0b0b0b0b.dep-manifest.json`, `${LANE_ID}.meta.json`];
    for (const name of [old, fresh]) write(manifestsDir, name, "{}");
    const longAgo = new Date(Date.now() - STALE_CLAIM_LOCK_MS * 2);
    for (const name of [live, old]) fs.utimesSync(path.join(manifestsDir, name), longAgo, longAgo);
    const maintained = async () => {
      await poolFor([LANE_ID]).recoverAndMaintain();
      return fs.readdirSync(manifestsDir).sort();
    };
    write(manifestsDir, meta, "{");
    expect(await maintained()).toEqual([live, old, fresh, meta].sort());
    write(manifestsDir, meta, good);
    expect(await maintained()).toEqual([live, fresh, meta].sort());
  });

  it("gets a new manifest from a process that was paused for long, while maintenance runs", async () => {
    const { pool, poolFor, lane, record, manifestsDir } = await claimedLane();
    pool.endFreshHandoff(LANE_ID);
    const before = record()!;
    const next = `${LANE_ID}.0a0a0a0a.dep-manifest.json`;
    const [marker, meta] = [`${next}.writing`, `${LANE_ID}.meta.json`];
    const longAgo = new Date(Date.now() - STALE_CLAIM_LOCK_MS * 2);
    // It always runs, and belongs to the system.
    write(manifestsDir, marker, { pid: process.platform === "win32" ? 4 : 1 });
    fs.copyFileSync(path.join(manifestsDir, before.depManifestFile!), path.join(manifestsDir, next));
    for (const name of [next, marker]) fs.utimesSync(path.join(manifestsDir, name), longAgo, longAgo);
    await poolFor([LANE_ID]).recoverAndMaintain();
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([before.depManifestFile!, next, marker, meta].sort());
    // It goes on just when the next maintenance looks for its marker.
    const readFileSync = fs.readFileSync;
    let isDone = false;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      if (!isDone && String(args[0]).endsWith(marker)) {
        isDone = true;
        write(manifestsDir, meta, { ...before, depManifestFile: next });
        for (const name of [marker, before.depManifestFile!]) fs.rmSync(path.join(manifestsDir, name));
      }
      return readFileSync(...args);
    }) as never);
    await poolFor([LANE_ID]).recoverAndMaintain();
    expect(isDone).toBe(true);
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([next, meta].sort());
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall: { ignoreScripts: false } })).toBe(true);
    await pool.dropUnusedInstallCopies(LANE_ID, lane);
    expect(fs.existsSync(path.join(lane, "node_modules"))).toBe(false);
  });

  it("has a marker beside its new manifest until it names that one", async () => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const renameSync = fs.renameSync;
    const steps: string[] = [];
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const isMarked = fs.readdirSync(manifestsDir).some((name) => name.endsWith(".writing"));
      if (String(to).startsWith(manifestsDir)) steps.push(`${isMarked ? "marked" : "unmarked"} ${path.extname(String(to).replace(/\.json$/, ""))}`);
      renameSync(from, to);
    });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(steps).toEqual(["unmarked .writing", "marked .dep-manifest", "marked .meta"]);
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([record()!.depManifestFile!, `${LANE_ID}.meta.json`].sort());
  });

  it("loses what a crashed process left, and a deleted lane its saved index", async () => {
    const { pool, poolFor, record, manifestsDir } = await claimedLane();
    const left = `${LANE_ID}.0a0a0a0a.dep-manifest.json`;
    write(manifestsDir, left, "{}");
    write(manifestsDir, `${left}.writing`, { pid: 99_999_999 });
    const longAgo = new Date(Date.now() - STALE_CLAIM_LOCK_MS * 2);
    fs.utimesSync(path.join(manifestsDir, left), longAgo, longAgo);
    const indexDir = path.join(pool.poolRoot, "recycle-index");
    for (const id of [LANE_ID, "deleted"]) write(indexDir, `${id}.index`, "index");
    const temp = `.${LANE_ID}.meta.json.tmp-1-0a0a`;
    const tempDirsOfPool = [manifestsDir, pool.slotsDir, path.join(pool.poolRoot, "manifests")];
    for (const dir of tempDirsOfPool) {
      write(dir, temp, "{");
      fs.utimesSync(path.join(dir, temp), new Date(0), new Date(0));
    }
    write(manifestsDir, "deleted.0a0a0a0a.dep-manifest.json.writing", { pid: process.pid });
    await tenMinutesLater(() => poolFor([LANE_ID]).recoverAndMaintain());
    expect(tempDirsOfPool.filter((dir) => fs.existsSync(path.join(dir, temp)))).toEqual([]);
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([record()!.depManifestFile!, `${LANE_ID}.meta.json`].sort());
    expect(fs.readdirSync(indexDir)).toEqual([`${LANE_ID}.index`]);
  });

  it("keeps its files while the deleted lane becomes a spare, whatever their age, and not after that", async () => {
    const { root, hooks, pool, poolFor, recycle, manifestsDir } = await claimedLane();
    const indexDir = path.join(pool.poolRoot, "recycle-index");
    const files = () => [manifestsDir, indexDir].flatMap((dir) => fs.readdirSync(dir)).sort();
    pool.captureIndexForRecycle(LANE_ID, path.join(root, ".git", "worktrees", "lane"));
    const before = files();
    expect(before).toEqual([`${LANE_ID}.dep-manifest.json`, `${LANE_ID}.index`, `${LANE_ID}.meta.json`]);
    let during: string[] = [];
    // The recycler asks for the free disk space before it reads any of them.
    hooks.freeDisk = async () => {
      hooks.freeDisk = async () => null;
      const [lock] = fs.readdirSync(pool.slotsDir).filter((name) => name.endsWith(".claim.lock"));
      await tenMinutesLater(() => {
        // As its worker does.
        fs.utimesSync(path.join(pool.slotsDir, lock!), new Date(Date.now()), new Date(Date.now()));
        return poolFor([]).recoverAndMaintain();
      });
      during = files();
      return null;
    };
    expect(await recycle()).toMatchObject({ recycled: true, depRoots: [WEB, "node_modules"] });
    expect(during).toEqual(before);
    expect(files()).toEqual([]);
    // One that a program held, so the recycler could not remove it.
    write(indexDir, `${LANE_ID}.index`, "index");
    await tenMinutesLater(() => poolFor([]).recoverAndMaintain());
    expect(files()).toEqual([]);
  });

  it("keeps its files from its claim until it is in the database, and an old one that never got there loses them", async () => {
    const { pool, poolFor, manifestsDir } = await claimedLane();
    const files = () => fs.readdirSync(manifestsDir).sort();
    const claimed = files();
    expect(claimed).toEqual([`${LANE_ID}.dep-manifest.json`, `${LANE_ID}.meta.json`]);
    // Not on every disk does the rename for the lane say that it is new.
    expect(Date.now() - fs.statSync(path.join(manifestsDir, claimed[0]!)).mtimeMs).toBeLessThan(STALE_CLAIM_LOCK_MS);
    // Where that could not be set, the rename does.
    fs.utimesSync(path.join(manifestsDir, claimed[0]!), new Date(0), new Date(0));
    await poolFor([]).recoverAndMaintain();
    expect(files()).toEqual(claimed);
    // The claim takes long, and still has the slot's lock.
    const lock = path.join(pool.slotsDir, "spare-0a0a0a0a.claim.lock");
    await tenMinutesLater(async () => {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, laneId: LANE_ID }));
      fs.utimesSync(lock, new Date(Date.now()), new Date(Date.now()));
      await poolFor([]).recoverAndMaintain();
      expect(files()).toEqual(claimed);
      fs.rmSync(lock);
      await poolFor([]).recoverAndMaintain();
    });
    expect(files()).toEqual([]);
  });

  it("keeps its files when another process makes it right after maintenance read which lanes there are", async () => {
    const { poolFor, manifestsDir } = await claimedLane();
    let isMade = false;
    // Later, so it is not the age of the files that keeps them.
    await tenMinutesLater(() => poolFor(() => {
      if (isMade) return [LANE_ID];
      isMade = true;
      write(manifestsDir, "new.meta.json", "{}");
      write(manifestsDir, "new.dep-manifest.json", "{}");
      return [LANE_ID];
    }).recoverAndMaintain());
    expect(fs.readdirSync(manifestsDir)).toEqual(expect.arrayContaining(["new.dep-manifest.json", "new.meta.json"]));
  });

  it.each([
    ["was just made", false], ["is in the database by then", true],
  ])("keeps its files when maintenance is paused for long after it read the lanes, and the lane %s", async (_what, isSaved) => {
    const { poolFor, manifestsDir } = await claimedLane();
    const claimed = fs.readdirSync(manifestsDir);
    const now = Date.now;
    let offset = isSaved ? STALE_CLAIM_LOCK_MS * 2 : 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    let reads = 0;
    await poolFor(() => {
      reads += 1;
      if (reads > 1) return isSaved ? [LANE_ID] : [];
      // As with the computer asleep.
      offset += STALE_CLAIM_LOCK_MS * 2;
      return [];
    }).recoverAndMaintain();
    expect(reads).toBeGreaterThan(0);
    expect(fs.readdirSync(manifestsDir)).toEqual(claimed);
  });

  it("takes nothing out of a folder that a pool folder became a link to, nor puts anything there", async () => {
    const { hooks, pool, poolFor, lane, recycle } = await claimedLane();
    const elsewhere = tempDir();
    const dirs = ["slots", "manifests", "quarantine", "lane-manifests", "recycle-index"];
    const temp = ".x.meta.json.tmp-1-0a0a";
    // Keep one ready spare so Step 4 wants to evict it when freeDisk returns 0, and put trash in quarantine for Step 5.
    expect(await pool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    write(pool.poolRoot, "quarantine/old-trash/keep.txt", "pool");
    for (const dir of dirs) {
      for (const name of [temp, `${LANE_ID}.meta.json`, `${LANE_ID}.dep-manifest.json`, `${LANE_ID}.index`]) write(elsewhere, `${dir}/${name}`, "{}");
      fs.utimesSync(path.join(elsewhere, dir, temp), new Date(0), new Date(0));
    }
    write(elsewhere, "quarantine/old-trash/keep.txt", "keep");
    const readySlotId = fs.readdirSync(path.join(pool.poolRoot, "slots")).find((name) => name.endsWith(".meta.json"))!.slice(0, -".meta.json".length);
    write(elsewhere, `slots/${readySlotId}/keep.txt`, "keep");
    write(elsewhere, `slots/${readySlotId}.meta.json`, "{}");
    write(elsewhere, `manifests/${readySlotId}.dep-manifest.json`, "{}");
    const files = () => dirs.map((dir) => fs.readdirSync(path.join(elsewhere, dir)).sort());
    const before = files();
    const removeBg = vi.spyOn(laneFolderRemoval, "removeLaneTrashInBackground");
    // Only after maintenance looked whether the pool is in its place (triggers lowDisk eviction + quarantine sweep).
    hooks.freeDisk = async () => {
      for (const dir of dirs) redirect(pool.poolRoot, dir, elsewhere);
      return 0;
    };
    const res = await tenMinutesLater(() => poolFor([]).recoverAndMaintain());
    expect(res).toMatchObject({ evictedSpares: 0 });
    expect(removeBg).not.toHaveBeenCalled();
    expect(fs.readdirSync(pool.poolRoot)).toContain("old-slots");
    expect(files()).toEqual(before);
    expect(fs.readFileSync(path.join(elsewhere, "quarantine", "old-trash", "keep.txt"), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(elsewhere, "slots", readySlotId, "keep.txt"), "utf8")).toBe("keep");
    // A lane that has no record yet, whose setup copied packages.
    await pool.recordLaneDepManifest("other", lane, [WEB]);
    expect(files()).toEqual(before);
    const fallbackRemove = vi.fn();
    expect(await recycle(fallbackRemove)).toEqual({ recycled: false, reason: "disabled" });
    expect(fallbackRemove).toHaveBeenCalledTimes(1);
    expect(files()).toEqual(before);
  });

  it("stops Steps 1 and 2 when pool folders become links during the initial git probe", async () => {
    const { pool, poolFor } = await claimedLane();
    const elsewhere = tempDir();
    write(pool.poolRoot, "quarantine/q.txt", "q");
    write(pool.poolRoot, "warm.lock", JSON.stringify({ pid: 999999, claimedAt: "2000-01-01T00:00:00.000Z" }));
    fs.utimesSync(path.join(pool.poolRoot, "warm.lock"), new Date(0), new Date(0));
    write(elsewhere, "slots/stale.claim.lock", JSON.stringify({ pid: 999999, claimedAt: "2000-01-01T00:00:00.000Z" }));
    fs.utimesSync(path.join(elsewhere, "slots", "stale.claim.lock"), new Date(0), new Date(0));
    write(elsewhere, "slots/not-a-spare.meta.json", "{}");
    write(elsewhere, "slots/spare-deadbeef.meta.json", { version: 1, slotId: "spare-deadbeef", state: "broken", gitWorktreeId: "wt-dead" });
    write(elsewhere, "slots/orphan-dir/keep.txt", "keep");
    write(elsewhere, "manifests/spare-deadbeef.dep-manifest.json", "{}");
    write(elsewhere, "quarantine/victim/keep.txt", "keep");
    const dirs = ["slots", "manifests", "quarantine"];
    const snapshot = () => dirs.map((dir) => fs.readdirSync(path.join(elsewhere, dir)).sort());
    const before = snapshot();
    const realRunGit = gitModule.runGit;
    const removeBg = vi.spyOn(laneFolderRemoval, "removeLaneTrashInBackground");
    const gitSpy = vi.spyOn(gitModule, "runGit").mockImplementationOnce(async (...args: Parameters<typeof gitModule.runGit>) => {
      const out = await realRunGit(...args);
      for (const dir of dirs) redirect(pool.poolRoot, dir, elsewhere);
      return out;
    });
    const res = await poolFor([LANE_ID]).recoverAndMaintain();
    expect(gitSpy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ cleanedLocks: 0, cleanedOrphanSlots: 0, cleanedOrphanAdminDirs: 0, evictedSpares: 0 });
    expect(removeBg).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(pool.poolRoot, "warm.lock"))).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(fs.readFileSync(path.join(elsewhere, "slots", "orphan-dir", "keep.txt"), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(elsewhere, "quarantine", "victim", "keep.txt"), "utf8")).toBe("keep");
  });

  it("stops eviction, quarantine sweep, and Step 6 temp cleanup when links appear mid-Step 4 or inside quarantine", async () => {
    const { root, hooks, pool } = await claimedLane();
    const elsewhere = tempDir();
    const worktreesDir = path.join(root, ".ade", "worktrees");
    const twoSparePool = createLaneHotSparePool({
      projectRoot: root,
      worktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      getFreeDiskBytesFn: () => hooks.freeDisk(),
      defaultRacyWaitMs: 0,
      listActiveLaneIds: () => new Set([LANE_ID]),
    });
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    fs.mkdirSync(path.join(pool.poolRoot, "quarantine"), { recursive: true });
    write(elsewhere, "victim/keep.txt", "keep");
    createTestDirectoryLink(path.join(elsewhere, "victim"), path.join(pool.poolRoot, "quarantine", "linked-trash"));
    write(elsewhere, "quarantine/other/keep.txt", "keep");
    const oldTmp = ".x.meta.json.tmp-1-0a0a";
    write(elsewhere, `manifests/${oldTmp}`, "{}");
    fs.utimesSync(path.join(elsewhere, "manifests", oldTmp), new Date(0), new Date(0));
    const slots = fs.readdirSync(path.join(pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json")).map((n) => n.slice(0, -".meta.json".length)).sort();
    expect(slots).toHaveLength(2);
    const metaBySlot = new Map(slots.map((id) => [
      id,
      JSON.parse(fs.readFileSync(path.join(pool.poolRoot, "slots", `${id}.meta.json`), "utf8")) as { gitWorktreeId: string },
    ]));
    for (const id of slots) write(elsewhere, `manifests/${id}.dep-manifest.json`, "{}");
    const removeBg = vi.spyOn(laneFolderRemoval, "removeLaneTrashInBackground").mockImplementation(() => {});
    let evictedSlotId: string | null = null;
    const poolWithRename = createLaneHotSparePool({
      projectRoot: root,
      worktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      getFreeDiskBytesFn: async () => 0,
      defaultRacyWaitMs: 0,
      listActiveLaneIds: () => new Set([LANE_ID]),
      renameSyncFn: (src, dst) => {
        fs.renameSync(src, dst);
        if (!evictedSlotId) {
          evictedSlotId = path.basename(src);
          redirect(pool.poolRoot, "quarantine", elsewhere);
          redirect(pool.poolRoot, "manifests", elsewhere);
        }
      },
    });
    // First, verify a symlink inside a real quarantine directory is never passed to background removal.
    hooks.freeDisk = async () => null;
    await twoSparePool.recoverAndMaintain();
    expect(removeBg).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(elsewhere, "victim", "keep.txt"), "utf8")).toBe("keep");
    // Now force low-disk eviction of 2 ready spares where eviction #1 redirects quarantine & manifests mid-Step 4.
    const res = await poolWithRename.recoverAndMaintain();
    expect(evictedSlotId).toBeTruthy();
    expect(res.evictedSpares).toBe(1);
    // Quarantine became a link during renameSyncFn, so background removal must NOT be dispatched through the link.
    expect(removeBg).not.toHaveBeenCalled();
    // Second spare stayed completely intact (dir, meta, and git admin record).
    const survivorId = slots.find((id) => id !== evictedSlotId)!;
    expect(fs.existsSync(path.join(pool.poolRoot, "slots", survivorId))).toBe(true);
    expect(fs.existsSync(path.join(pool.poolRoot, "slots", `${survivorId}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(root, ".git", "worktrees", metaBySlot.get(survivorId)!.gitWorktreeId))).toBe(true);
    // Redirected quarantine and manifests (including Step 6 abandoned temp file) stayed untouched.
    expect(fs.readFileSync(path.join(elsewhere, "quarantine", "other", "keep.txt"), "utf8")).toBe("keep");
    expect(fs.existsSync(path.join(elsewhere, "manifests", oldTmp))).toBe(true);
    for (const id of slots) expect(fs.existsSync(path.join(elsewhere, "manifests", `${id}.dep-manifest.json`))).toBe(true);
  });

  it("re-checks claimed spares during eviction, unlinks linked slot dirs safely, pins post-dispatch quarantine removal, and fails closed on dangling slotsDir", async () => {
    // 1. Two spares with targetCount=1, sufficient disk, neither idle: claiming one during freeDisk
    //    must refresh remainingReady so the surviving spare is NOT evicted as excess.
    const { root, hooks, pool, poolFor } = await claimedLane();
    const worktreesDir = path.join(root, ".ade", "worktrees");
    const twoSparePool = createLaneHotSparePool({
      projectRoot: root,
      worktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      getFreeDiskBytesFn: async () => null,
      defaultRacyWaitMs: 0,
    });
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    const lane2Dir = path.join(worktreesDir, "lane-2");
    hooks.freeDisk = async () => {
      expect(await pool.claimSpare({
        laneId: "00000002-1111-4111-8111-111111111111",
        branchRef: "daex/lane-2",
        startPoint: "main",
        targetWorktreePath: lane2Dir,
        branchPreexisted: false,
      })).toMatchObject({ hit: true });
      return null;
    };
    expect(await poolFor([LANE_ID, "00000002-1111-4111-8111-111111111111"]).recoverAndMaintain()).toMatchObject({ evictedSpares: 0 });
    expect(fs.existsSync(lane2Dir)).toBe(true);
    const remainingSlots = fs.readdirSync(path.join(pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json"));
    expect(remainingSlots).toHaveLength(1);
    hooks.freeDisk = async () => null;

    // 2. A symlinked slot dir inside a real slotsDir unlinks only the link itself and frees the slot without touching its target.
    const slotId = remainingSlots[0]!.slice(0, -".meta.json".length);
    const elsewhere = tempDir();
    write(elsewhere, "victim/keep.txt", "keep");
    fs.rmSync(path.join(pool.poolRoot, "slots", slotId), { recursive: true, force: true });
    createTestDirectoryLink(path.join(elsewhere, "victim"), path.join(pool.poolRoot, "slots", slotId));
    expect(await poolFor([LANE_ID, "00000002-1111-4111-8111-111111111111"]).recoverAndMaintain()).toMatchObject({ cleanedOrphanSlots: 1 });
    expect(fs.lstatSync(path.join(pool.poolRoot, "slots", slotId), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(pool.poolRoot, "slots", `${slotId}.meta.json`))).toBe(false);
    expect(fs.readFileSync(path.join(elsewhere, "victim", "keep.txt"), "utf8")).toBe("keep");

    // 3. Post-dispatch swap of quarantine to a link cannot redirect Step 5's real background remover into elsewhere.
    write(pool.poolRoot, "quarantine/swap-entry/a.txt", "pool");
    write(elsewhere, "quarantine/swap-entry/keep.txt", "keep");
    let failedEvent: string | null = null;
    let failedError: string | null = null;
    const eventsLogger = {
      debug: () => {},
      info: () => {},
      warn: (ev: string, meta?: { error?: string }) => {
        if (ev === "lane.delete.background_remove_failed") {
          failedEvent = ev;
          failedError = meta?.error ?? null;
        }
      },
      error: () => {},
    } as never;
    const realBgPool = createLaneHotSparePool({
      projectRoot: root,
      worktreesDir,
      defaultBaseRef: "main",
      logger: eventsLogger,
      getFreeDiskBytesFn: async () => null,
      defaultRacyWaitMs: 0,
      listActiveLaneIds: () => new Set([LANE_ID, "00000002-1111-4111-8111-111111111111"]),
    });
    const realRemoveBg = laneFolderRemoval.removeLaneTrashInBackground;
    const bgSpy = vi.spyOn(laneFolderRemoval, "removeLaneTrashInBackground").mockImplementationOnce((trashPath, logger, opts) => {
      expect(opts?.expectedRealPath).toBeTruthy();
      // The swap comes whole, right before the remover's next read: one between its two steps finds no folder, and the removal ends as done.
      const lstat = fs.promises.lstat.bind(fs.promises);
      const swap = vi.spyOn(fs.promises, "lstat").mockImplementationOnce((async (target: fs.PathLike) => {
        redirect(pool.poolRoot, "quarantine", elsewhere);
        return await lstat(target);
      }) as typeof fs.promises.lstat);
      realRemoveBg(trashPath, logger, opts);
      swap.mockRestore();
    });
    await realBgPool.recoverAndMaintain();
    expect(bgSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(failedEvent).toBe("lane.delete.background_remove_failed"), { timeout: 10_000 });
    expect(failedError).toContain("The folder moved after it was checked.");
    expect(fs.readFileSync(path.join(elsewhere, "quarantine", "swap-entry", "keep.txt"), "utf8")).toBe("keep");
    // Restore real quarantine dir for sub-case 4.
    fs.unlinkSync(path.join(pool.poolRoot, "quarantine"));
    fs.renameSync(path.join(pool.poolRoot, "old-quarantine"), path.join(pool.poolRoot, "quarantine"));

    // 4. A dangling junction at slotsDir during Step 6 fails closed in lanesInUse() and preserves recycling files.
    write(pool.poolRoot, `recycle-index/${LANE_ID}.index`, "idx");
    const danglingTarget = path.join(elsewhere, "vanished");
    fs.mkdirSync(danglingTarget, { recursive: true });
    let reads = 0;
    await tenMinutesLater(() => poolFor(() => {
      reads += 1;
      if (reads === 1) {
        fs.renameSync(path.join(pool.poolRoot, "slots"), path.join(pool.poolRoot, "old-slots"));
        createTestDirectoryLink(danglingTarget, path.join(pool.poolRoot, "slots"));
        fs.rmSync(danglingTarget, { recursive: true, force: true });
      }
      return [];
    }).recoverAndMaintain());
    expect(reads).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(pool.poolRoot, "lane-manifests", `${LANE_ID}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(pool.poolRoot, "recycle-index", `${LANE_ID}.index`))).toBe(true);
  });

  it("guards claimSpare, moveDepRootAside, and recycleOrRemoveTrash against post-await linked pool folders", async () => {
    // 1. claimSpare aborts cleanly if slotsDir is redirected during async eligibility/commit resolution.
    const { root, hooks, pool, lane, recycle } = await claimedLane();
    expect(await pool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    const slotId = fs.readdirSync(path.join(pool.poolRoot, "slots")).find((n) => n.endsWith(".meta.json"))!.slice(0, -".meta.json".length);
    const elsewhere = tempDir();
    write(elsewhere, `slots/${slotId}/keep.txt`, "keep");
    write(elsewhere, `slots/${slotId}.meta.json`, "{}");
    const realRunGit = gitModule.runGit;
    let swappedOnClaim = false;
    vi.spyOn(gitModule, "runGit").mockImplementation(async (...args: Parameters<typeof gitModule.runGit>) => {
      const out = await realRunGit(...args);
      if (!swappedOnClaim && Array.isArray(args[0]) && args[0].includes("rev-parse")) {
        swappedOnClaim = true;
        redirect(pool.poolRoot, "slots", elsewhere);
      }
      return out;
    });
    const claimRes = await pool.claimSpare({
      laneId: "00000003-1111-4111-8111-111111111111",
      branchRef: "daex/lane-3",
      startPoint: "main",
      targetWorktreePath: path.join(root, ".ade", "worktrees", "lane-3"),
      branchPreexisted: false,
    });
    expect(swappedOnClaim).toBe(true);
    expect(claimRes).toMatchObject({ hit: false, fallbackReason: "disabled" });
    expect(fs.readFileSync(path.join(elsewhere, "slots", slotId, "keep.txt"), "utf8")).toBe("keep");
    expect(fs.existsSync(path.join(elsewhere, "slots", `${slotId}.claim.lock`))).toBe(false);
    vi.restoreAllMocks();
    // Restore real slotsDir for sub-case 2.
    fs.unlinkSync(path.join(pool.poolRoot, "slots"));
    fs.renameSync(path.join(pool.poolRoot, "old-slots"), path.join(pool.poolRoot, "slots"));

    // 2. claimSpare rejects a symlinked slot dir by unlinking only the link (never touching its target).
    write(elsewhere, "slot-victim/keep.txt", "keep");
    fs.rmSync(path.join(pool.poolRoot, "slots", slotId), { recursive: true, force: true });
    createTestDirectoryLink(path.join(elsewhere, "slot-victim"), path.join(pool.poolRoot, "slots", slotId));
    const linkClaimRes = await pool.claimSpare({
      laneId: "00000004-1111-4111-8111-111111111111",
      branchRef: "daex/lane-4",
      startPoint: "main",
      targetWorktreePath: path.join(root, ".ade", "worktrees", "lane-4"),
      branchPreexisted: false,
    });
    expect(linkClaimRes).toMatchObject({ hit: false, fallbackReason: "slot-corrupted" });
    expect(fs.lstatSync(path.join(pool.poolRoot, "slots", slotId), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(elsewhere, "slot-victim", "keep.txt"), "utf8")).toBe("keep");

    // 3. moveDepRootAside (via dropUnusedInstallCopies) refuses when quarantineDir is a link.
    fs.mkdirSync(path.join(pool.poolRoot, "quarantine"), { recursive: true });
    write(elsewhere, "quarantine/existing/keep.txt", "keep");
    redirect(pool.poolRoot, "quarantine", elsewhere);
    await expect(pool.dropUnusedInstallCopies(LANE_ID, lane, WEB)).rejects.toThrow("or delete the folder, then run the lane's setup again");
    expect(fs.readdirSync(path.join(elsewhere, "quarantine"))).toEqual(["existing"]);
    expect(fs.readFileSync(path.join(elsewhere, "quarantine", "existing", "keep.txt"), "utf8")).toBe("keep");
    // Restore real quarantineDir for sub-case 4.
    fs.unlinkSync(path.join(pool.poolRoot, "quarantine"));
    fs.renameSync(path.join(pool.poolRoot, "old-quarantine"), path.join(pool.poolRoot, "quarantine"));

    // 4. recycleOrRemoveTrash aborts cleanly if quarantineDir is redirected during freeDisk,
    //    passes exact expectedRealPath on fallbackRemove, and never writes into elsewhere/quarantine.
    hooks.freeDisk = async () => {
      redirect(pool.poolRoot, "quarantine", elsewhere);
      return null;
    };
    const fallbackCalls: Array<{ p: string; opts?: { expectedRealPath?: string } }> = [];
    const recycleRes = await recycle((p: string, opts?: { expectedRealPath?: string }) => {
      fallbackCalls.push({ p, opts });
    });
    expect(recycleRes).toEqual({ recycled: false, reason: "disabled" });
    expect(fallbackCalls).toHaveLength(1);
    expect(fallbackCalls[0]!.p.startsWith(path.join(pool.poolRoot, "slots") + path.sep)).toBe(true);
    expect(fallbackCalls[0]!.opts?.expectedRealPath).toBe(fs.realpathSync.native(fallbackCalls[0]!.p));
    expect(fs.readdirSync(path.join(elsewhere, "quarantine"))).toEqual(["existing"]);
    // Restore real quarantineDir and clean moved slot for sub-case 5.
    fs.unlinkSync(path.join(pool.poolRoot, "quarantine"));
    fs.renameSync(path.join(pool.poolRoot, "old-quarantine"), path.join(pool.poolRoot, "quarantine"));
    fs.rmSync(fallbackCalls[0]!.p, { recursive: true, force: true });

    // 5. recycleOrRemoveTrash rejects a linked trash folder by unlinking only the link (no leak into slots/).
    hooks.freeDisk = async () => null;
    const victimTrashTarget = path.join(elsewhere, "linked-trash-victim");
    write(victimTrashTarget, "keep.txt", "keep");
    const linkedTrashPath = path.join(root, ".ade", "worktrees", ".ade-deleting-linked-trash");
    createTestDirectoryLink(victimTrashTarget, linkedTrashPath);
    const slotsBefore = fs.readdirSync(path.join(pool.poolRoot, "slots"));
    const linkedFallbackCalls: string[] = [];
    const linkedRecycleRes = await pool.recycleOrRemoveTrash({
      laneId: "00000009-1111-4111-8111-111111111111",
      trashPath: linkedTrashPath,
      fallbackRemove: (p) => { linkedFallbackCalls.push(p); },
    });
    expect(linkedRecycleRes).toEqual({ recycled: false, reason: "linked-trash" });
    expect(fs.lstatSync(linkedTrashPath, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(victimTrashTarget, "keep.txt"), "utf8")).toBe("keep");
    expect(fs.readdirSync(path.join(pool.poolRoot, "slots"))).toEqual(slotsBefore);
    expect(linkedFallbackCalls).toHaveLength(0);

    // 6. warmSpare refuses to clone deps outside the pool if the slot folder is redirected during scanDepTreeSafety.
    const outsideSlotWarm = path.join(elsewhere, "warm-slot-victim");
    write(outsideSlotWarm, "apps/web/keep.txt", "keep");
    const realReaddirPromises = fs.promises.readdir;
    let swappedDuringDepScan = false;
    let swappedSlotDir = "";
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: Parameters<typeof realReaddirPromises>) => {
      const res = await realReaddirPromises(...args);
      if (!swappedDuringDepScan && String(args[0]).endsWith(path.join("apps", "web", "node_modules"))) {
        const slotsRoot = path.join(pool.poolRoot, "slots");
        const activeSlot = fs.readdirSync(slotsRoot).find((n) => n.startsWith("spare-") && !n.includes("."));
        if (activeSlot) {
          swappedDuringDepScan = true;
          swappedSlotDir = path.join(slotsRoot, activeSlot);
          fs.renameSync(swappedSlotDir, path.join(pool.poolRoot, "old-slot-warm"));
          createTestDirectoryLink(outsideSlotWarm, swappedSlotDir);
        }
      }
      return res;
    }) as never);
    const warmSwapRes = await pool.warmSpare({ depRootsToClone: [WEB], racyWaitMs: 0 });
    expect(swappedDuringDepScan).toBe(true);
    expect(warmSwapRes.warmed).toBe(false);
    expect(fs.existsSync(path.join(outsideSlotWarm, "apps", "web", "node_modules"))).toBe(false);
    expect(fs.readFileSync(path.join(outsideSlotWarm, "apps", "web", "keep.txt"), "utf8")).toBe("keep");
    vi.restoreAllMocks();
    if (swappedSlotDir && fs.lstatSync(swappedSlotDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.unlinkSync(swappedSlotDir);
    }
    fs.rmSync(path.join(pool.poolRoot, "old-slot-warm"), { recursive: true, force: true });

    // 7. claimSpare with a dep-carrying spare fails & rolls back (and vacates targetWorktreePath synchronously)
    //    if lane-manifests AND quarantine are redirected before provenance is persisted.
    expect(await pool.warmSpare({ depRootsToClone: [WEB], racyWaitMs: 0 })).toMatchObject({ warmed: true });
    fs.mkdirSync(path.join(elsewhere, "lane-manifests"), { recursive: true });
    const target7 = path.join(root, ".ade", "worktrees", "lane-7-rollback");
    const rollbackClaimRes = await pool.claimSpare({
      laneId: "00000007-1111-4111-8111-111111111111",
      branchRef: "daex/lane-7-rollback",
      startPoint: "main",
      targetWorktreePath: target7,
      branchPreexisted: false,
      onClaimStep: async (step) => {
        if (step === "advance_branch") {
          redirect(pool.poolRoot, "lane-manifests", elsewhere);
          redirect(pool.poolRoot, "quarantine", elsewhere);
        }
      },
    });
    expect(rollbackClaimRes.hit).toBe(false);
    // Target path must already be vacated synchronously so fallback `git worktree add` succeeds!
    expect(fs.existsSync(target7)).toBe(false);
    expect(fs.readdirSync(path.join(elsewhere, "lane-manifests"))).toEqual([]);
    expect(fs.readdirSync(path.join(elsewhere, "quarantine"))).toEqual(["existing"]);
    const addFallback = await gitModule.runGit(["worktree", "add", "-b", "daex/lane-7-rollback", target7, "main"], { cwd: root });
    expect(addFallback.exitCode).toBe(0);
    // Restore real folders so teardown runs cleanly.
    fs.unlinkSync(path.join(pool.poolRoot, "lane-manifests"));
    fs.renameSync(path.join(pool.poolRoot, "old-lane-manifests"), path.join(pool.poolRoot, "lane-manifests"));
    fs.unlinkSync(path.join(pool.poolRoot, "quarantine"));
    fs.renameSync(path.join(pool.poolRoot, "old-quarantine"), path.join(pool.poolRoot, "quarantine"));

    // 8. recordLaneDepManifest does NOT retire the previous manifest if saveLaneProvenance returns false
    //    even while lane-manifests stays accessible on disk (proving `isSaved` gates retirement).
    const sub8 = await claimedLane();
    const laneManifests8 = path.join(sub8.pool.poolRoot, "lane-manifests");
    const prevMetaPath = path.join(laneManifests8, `${LANE_ID}.meta.json`);
    const prevManifestFile = (JSON.parse(fs.readFileSync(prevMetaPath, "utf8")) as { depManifestFile: string }).depManifestFile;
    const prevManifestPath = path.join(laneManifests8, prevManifestFile);
    expect(fs.existsSync(prevManifestPath)).toBe(true);
    const realRenameSync = fs.renameSync;
    const realLstatSync = fs.lstatSync;
    let sawNewManifestWrite = false;
    let simulatedSaveRefusal = false;
    vi.spyOn(fs, "renameSync").mockImplementation((src, dst) => {
      realRenameSync(src, dst);
      if (!sawNewManifestWrite && String(dst).endsWith(".dep-manifest.json")) {
        sawNewManifestWrite = true;
      }
    });
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (sawNewManifestWrite && !simulatedSaveRefusal && String(p) === laneManifests8) {
        simulatedSaveRefusal = true;
        return { isSymbolicLink: () => true, isDirectory: () => false } as fs.Stats;
      }
      return (realLstatSync as (...a: unknown[]) => unknown)(p, opts);
    }) as never);
    fs.cpSync(path.join(sub8.root, "docs", "node_modules"), path.join(sub8.lane, "docs", "node_modules"), { recursive: true });
    await sub8.pool.recordLaneDepManifest(LANE_ID, sub8.lane, [DOCS]);
    vi.restoreAllMocks();
    expect(simulatedSaveRefusal).toBe(true);
    expect((JSON.parse(fs.readFileSync(prevMetaPath, "utf8")) as { depManifestFile: string }).depManifestFile).toBe(prevManifestFile);
    expect(fs.existsSync(prevManifestPath)).toBe(true);

    // 9. Missing slot dep manifest rolls back cleanly (never returns hit: true without depManifestFile),
    //    and a refused quarantine rename falls through (`noInPlaceFallback: true`) to sibling trash rename
    //    so targetWorktreePath is vacated synchronously.
    const sub9WorktreesDir = path.join(sub8.root, ".ade", "worktrees");
    const sub9QuarantineDir = path.join(sub8.pool.poolRoot, "quarantine");
    let refusedQuarantineRename = false;
    const sub9Pool = createLaneHotSparePool({
      projectRoot: sub8.root,
      worktreesDir: sub9WorktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      getFreeDiskBytesFn: async () => null,
      renameSyncFn: (src, dst) => {
        if (!refusedQuarantineRename && dst.startsWith(`${sub9QuarantineDir}${path.sep}`)) {
          refusedQuarantineRename = true;
          throw Object.assign(new Error("EPERM quarantine rename refused"), { code: "EPERM" });
        }
        fs.renameSync(src, dst);
      },
      sleepFn: async () => {},
      defaultRacyWaitMs: 0,
    });
    expect(await sub9Pool.warmSpare({ depRootsToClone: [WEB], racyWaitMs: 0 })).toMatchObject({ warmed: true });
    const sub9ManifestsDir = path.join(sub8.pool.poolRoot, "manifests");
    for (const f of fs.readdirSync(sub9ManifestsDir)) {
      if (f.endsWith(".dep-manifest.json")) fs.rmSync(path.join(sub9ManifestsDir, f), { force: true });
    }
    const target9 = path.join(sub9WorktreesDir, "lane-9-missing-manifest");
    const res9 = await sub9Pool.claimSpare({
      laneId: "00000009-2222-4222-8222-222222222222",
      branchRef: "daex/lane-9-missing-manifest",
      startPoint: "main",
      targetWorktreePath: target9,
      branchPreexisted: false,
    });
    expect(res9.hit).toBe(false);
    expect(refusedQuarantineRename).toBe(true);
    expect(fs.existsSync(target9)).toBe(false);

    // 10. If rollback cannot vacate targetWorktreePath (both renames fail), claimSpare logs the
    //     original claim_rollback, does NOT run blocking in-process `fs.promises.rm`, throws
    //     occupiedTargetError (preserving original error as cause), and keeps the second spare intact.
    expect(await sub9Pool.warmSpare({ depRootsToClone: [], racyWaitMs: 0 })).toMatchObject({ warmed: true });
    expect(await sub9Pool.warmSpare({ depRootsToClone: [], racyWaitMs: 0 })).toMatchObject({ warmed: true });
    const target10 = path.join(sub9WorktreesDir, "lane-10-occupied");
    const loggedEvents10: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const sub10Pool = createLaneHotSparePool({
      projectRoot: sub8.root,
      worktreesDir: sub9WorktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: (event: string, meta?: Record<string, unknown>) => { loggedEvents10.push({ event, meta }); },
        error: (event: string, meta?: Record<string, unknown>) => { loggedEvents10.push({ event, meta }); },
      } as never,
      getFreeDiskBytesFn: async () => null,
      renameSyncFn: (src, dst) => {
        if (src === target10) {
          throw Object.assign(new Error("EBUSY held"), { code: "EBUSY" });
        }
        fs.renameSync(src, dst);
      },
      sleepFn: async () => {},
      defaultRacyWaitMs: 0,
    });
    const rmSpy10 = vi.spyOn(fs.promises, "rm");
    let caught10: unknown = null;
    try {
      await sub10Pool.claimSpare({
        laneId: "00000010-2222-4222-8222-222222222222",
        branchRef: "daex/lane-10-occupied",
        startPoint: "main",
        targetWorktreePath: target10,
        branchPreexisted: false,
        onClaimStep: async (step) => {
          if (step === "advance_branch") throw new Error("forced claim failure");
        },
      });
    } catch (err) {
      caught10 = err;
    }
    const rmCalls10 = rmSpy10.mock.calls.length;
    vi.restoreAllMocks();
    expect(caught10).toBeInstanceOf(Error);
    expect((caught10 as Error).message).toMatch(/EBUSY|vacate/i);
    expect(((caught10 as Error & { cause?: unknown }).cause as Error | undefined)?.message).toBe("forced claim failure");
    expect(rmCalls10).toBe(0);
    expect(loggedEvents10.some((e) => e.event === "lane.hot_spare.claim_rollback" && e.meta?.error === "forced claim failure")).toBe(true);
    // Second healthy spare must still survive untouched!
    const remainingSlots10 = fs.readdirSync(path.join(sub8.pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json"));
    expect(remainingSlots10).toHaveLength(1);
    fs.rmSync(target10, { recursive: true, force: true });

    // 11. Pre-existing occupied targetWorktreePath stops the slot loop before locking, leaving both spares intact.
    expect(await sub9Pool.warmSpare({ depRootsToClone: [], racyWaitMs: 0 })).toMatchObject({ warmed: true });
    const target11 = path.join(sub9WorktreesDir, "lane-11-preexisting");
    fs.mkdirSync(target11, { recursive: true });
    const res11 = await sub9Pool.claimSpare({
      laneId: "00000011-2222-4222-8222-222222222222",
      branchRef: "daex/lane-11-preexisting",
      startPoint: "main",
      targetWorktreePath: target11,
      branchPreexisted: false,
    });
    expect(res11.hit).toBe(false);
    expect(fs.readdirSync(path.join(sub8.pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json"))).toHaveLength(2);
    fs.rmSync(target11, { recursive: true, force: true });

    // 12. Branch-conflict rollback with held target logs claim_rollback, preserves the existing branch
    //     by rethrowing the branch-conflict error, and keeps the second spare intact.
    const target12 = path.join(sub9WorktreesDir, "lane-12-branch-conflict");
    const loggedEvents12: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const sub12Pool = createLaneHotSparePool({
      projectRoot: sub8.root,
      worktreesDir: sub9WorktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 2 }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: (event: string, meta?: Record<string, unknown>) => { loggedEvents12.push({ event, meta }); },
        error: (event: string, meta?: Record<string, unknown>) => { loggedEvents12.push({ event, meta }); },
      } as never,
      getFreeDiskBytesFn: async () => null,
      renameSyncFn: (src, dst) => {
        if (src === target12) {
          throw Object.assign(new Error("EBUSY held"), { code: "EBUSY" });
        }
        fs.renameSync(src, dst);
      },
      sleepFn: async () => {},
      defaultRacyWaitMs: 0,
    });
    const trashSpy12 = vi.spyOn(laneFolderRemoval, "removeLaneTrashInBackground").mockImplementation(() => {});
    await expect(sub12Pool.claimSpare({
      laneId: "00000012-2222-4222-8222-222222222222",
      branchRef: "daex/lane-12-branch-conflict",
      startPoint: "main",
      targetWorktreePath: target12,
      branchPreexisted: false,
      onClaimStep: async (step) => {
        if (step === "advance_branch") {
          await gitModule.runGit(["branch", "daex/lane-12-branch-conflict", "main"], { cwd: sub8.root });
        }
      },
    })).rejects.toThrow(/already exists/i);
    const trashCalls12 = [...trashSpy12.mock.calls];
    vi.restoreAllMocks();
    expect(loggedEvents12.some((e) => e.event === "lane.hot_spare.claim_rollback")).toBe(true);
    expect(trashCalls12).toHaveLength(1);
    expect(trashCalls12[0]![0]).toBe(target12);
    expect(trashCalls12[0]![2]).toEqual({ expectedRealPath: fs.realpathSync.native(target12) });
    // Existing branch created by another process must still exist!
    expect((await gitModule.runGit(["show-ref", "--verify", "--quiet", "refs/heads/daex/lane-12-branch-conflict"], { cwd: sub8.root })).exitCode).toBe(0);
    // Second spare must still survive!
    expect(fs.readdirSync(path.join(sub8.pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json"))).toHaveLength(1);
    fs.rmSync(target12, { recursive: true, force: true });
  });

  it("keeps surviving spare during an in-flight claimSpare and protects active cross-process claim in Step 2b", async () => {
    // 1a. In-flight claimSpare starts DURING `getFreeDiskBytesFn` on 1 of 2 spares (targetCount=1):
    //     Step 2 already collected both unlocked ready spares, so Step 4's refresh must prevent over-eviction.
    const { root, pool, poolFor } = await claimedLane();
    const worktreesDir = path.join(root, ".ade", "worktrees");
    const makeTwoSparePool = () =>
      createLaneHotSparePool({
        projectRoot: root,
        worktreesDir,
        defaultBaseRef: "main",
        getConfig: () => ({ targetCount: 2 }),
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
        getFreeDiskBytesFn: async () => null,
        defaultRacyWaitMs: 0,
      });
    const twoSparePool = makeTwoSparePool();
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });

    let releaseClaim = (): void => {};
    let inFlightClaim: ReturnType<typeof pool.claimSpare> | null = null;
    const maintPool1a = createLaneHotSparePool({
      projectRoot: root,
      worktreesDir,
      defaultBaseRef: "main",
      getConfig: () => ({ targetCount: 1 }),
      listActiveLaneIds: () => new Set([LANE_ID, "00000005-1111-4111-8111-111111111111"]),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      getFreeDiskBytesFn: async () => {
        const claimPaused = new Promise<void>((resolve) => { releaseClaim = resolve; });
        let hitPause!: () => void;
        const reachedPause = new Promise<void>((resolve) => { hitPause = resolve; });
        inFlightClaim = pool.claimSpare({
          laneId: "00000005-1111-4111-8111-111111111111",
          branchRef: "daex/lane-5",
          startPoint: "main",
          targetWorktreePath: path.join(worktreesDir, "lane-5"),
          branchPreexisted: false,
          onClaimStep: async (step) => {
            if (step === "advance_branch") {
              hitPause();
              await claimPaused;
            }
          },
        });
        await reachedPause;
        return null;
      },
      defaultRacyWaitMs: 0,
    });
    let maintRes: Awaited<ReturnType<typeof maintPool1a.recoverAndMaintain>>;
    try {
      maintRes = await maintPool1a.recoverAndMaintain();
    } finally {
      releaseClaim();
    }
    expect(maintRes.evictedSpares).toBe(0);
    expect(await inFlightClaim!).toMatchObject({ hit: true });
    const survivingMetas1a = fs.readdirSync(path.join(pool.poolRoot, "slots")).filter((n) => n.endsWith(".meta.json"));
    expect(survivingMetas1a).toHaveLength(1);

    // 1b. Oldest-first eviction vs newest-first claim AFTER Step 4's `liveReadySlots` refresh:
    //     warm a second spare so we have [older, newer]; when maintenance acquires older's eviction lock,
    //     simulate another process locking `newer` — under-lock recount must abort excess eviction.
    expect(await twoSparePool.warmSpare({ depRootsToClone: [] })).toMatchObject({ warmed: true });
    const slotsPath = path.join(pool.poolRoot, "slots");
    const metas1b = fs.readdirSync(slotsPath)
      .filter((n) => n.endsWith(".meta.json"))
      .map((n) => JSON.parse(fs.readFileSync(path.join(slotsPath, n), "utf8")) as { slotId: string; lastUsedAt: string })
      .sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
    expect(metas1b).toHaveLength(2);
    const olderSlot = metas1b[0]!;
    const newerSlot = metas1b[1]!;
    const realOpenSync = fs.openSync;
    let lockedNewerDuringEvict = false;
    vi.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof realOpenSync>) => {
      const fd = realOpenSync(...args);
      if (!lockedNewerDuringEvict && String(args[0]) === path.join(slotsPath, `${olderSlot.slotId}.claim.lock`)) {
        lockedNewerDuringEvict = true;
        write(pool.poolRoot, `slots/${newerSlot.slotId}.claim.lock`, { pid: process.pid, laneId: "concurrent-claim" });
      }
      return fd;
    }) as never);
    const maintRes1b = await poolFor([LANE_ID, "00000005-1111-4111-8111-111111111111"]).recoverAndMaintain();
    vi.restoreAllMocks();
    fs.rmSync(path.join(slotsPath, `${newerSlot.slotId}.claim.lock`), { force: true });
    expect(lockedNewerDuringEvict).toBe(true);
    expect(maintRes1b.evictedSpares).toBe(0);
    expect(fs.existsSync(path.join(slotsPath, olderSlot.slotId))).toBe(true);
    expect(fs.existsSync(path.join(slotsPath, `${olderSlot.slotId}.meta.json`))).toBe(true);

    // 2. Step 2b live .claim.lock recheck: if another process acquires .claim.lock and moves slots/<slotId>
    //    right after Step 2a's readdirSync, maintenance must NOT delete its git admin dir, meta.json, or manifest.
    const survivorId = olderSlot.slotId;
    const survivorMeta = JSON.parse(fs.readFileSync(path.join(pool.poolRoot, "slots", `${survivorId}.meta.json`), "utf8")) as { gitWorktreeId: string };
    write(pool.poolRoot, `manifests/${survivorId}.dep-manifest.json`, "{}");
    const realReaddirSync = fs.readdirSync;
    let simulatedClaim = false;
    vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof realReaddirSync>) => {
      const entries = realReaddirSync(...args);
      if (!simulatedClaim && String(args[0]) === path.join(pool.poolRoot, "slots")) {
        simulatedClaim = true;
        // Simulate cross-process claim acquiring lock and moving slot folder away AFTER readdirSync returned.
        write(pool.poolRoot, `slots/${survivorId}.claim.lock`, { pid: process.pid, laneId: "cross-proc" });
        fs.renameSync(path.join(pool.poolRoot, "slots", survivorId), path.join(worktreesDir, "cross-proc-lane"));
      }
      return entries;
    }) as never);
    const step2Res = await poolFor([LANE_ID, "00000005-1111-4111-8111-111111111111"]).recoverAndMaintain();
    expect(simulatedClaim).toBe(true);
    expect(step2Res.cleanedOrphanSlots).toBe(0);
    expect(fs.existsSync(path.join(root, ".git", "worktrees", survivorMeta.gitWorktreeId))).toBe(true);
    expect(fs.existsSync(path.join(pool.poolRoot, "slots", `${survivorId}.meta.json`))).toBe(true);
    expect(fs.existsSync(path.join(pool.poolRoot, "manifests", `${survivorId}.dep-manifest.json`))).toBe(true);
  });

  it("takes nothing out of a folder that a link leads to since maintenance last read the lanes", async () => {
    const { pool, poolFor } = await claimedLane();
    const elsewhere = tempDir();
    const gone = [["lane-manifests", "gone.meta.json"], ["recycle-index", "gone.index"]] as const;
    for (const [dir, name] of gone) for (const root of [pool.poolRoot, elsewhere]) write(root, `${dir}/${name}`, "{}");
    let reads = 0;
    await tenMinutesLater(() => poolFor(() => {
      reads += 1;
      // In each folder the lanes are read at the start, and again before its one file goes.
      if (reads % 2 === 0) redirect(pool.poolRoot, gone[reads / 2 - 1]![0], elsewhere);
      return [LANE_ID];
    }).recoverAndMaintain());
    expect(reads).toBe(4);
    for (const [dir, name] of gone) expect(fs.readdirSync(path.join(elsewhere, dir))).toEqual([name]);
  });

  it("isn't written into a folder that a link leads to since its packages were being read", async () => {
    const { pool, lane } = await claimedLane();
    const elsewhere = tempDir();
    fs.mkdirSync(path.join(elsewhere, "lane-manifests"));
    const lstat = fs.promises.lstat;
    const read = vi.spyOn(fs.promises, "lstat").mockImplementationOnce((async (...args: Parameters<typeof lstat>) => {
      redirect(pool.poolRoot, "lane-manifests", elsewhere);
      return lstat(...args);
    }) as never);
    // Also not for a moment.
    const renamed = vi.spyOn(fs, "renameSync");
    await pool.recordLaneDepManifest("other", lane, [WEB]);
    expect(read).toHaveBeenCalled();
    expect(fs.existsSync(path.join(pool.poolRoot, "old-lane-manifests"))).toBe(true);
    // The one rename is that of the folder itself.
    expect(renamed).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(path.join(elsewhere, "lane-manifests"))).toEqual([]);
  });

  it("loses the marker of a finished manifest that a program held, while this process still runs", async () => {
    const { root, pool, poolFor, lane, record, manifestsDir } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const rmSync = fs.rmSync;
    const held = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).endsWith(".writing")) throw Object.assign(new Error("EPERM: in use"), { code: "EPERM" });
      rmSync(target, options);
    });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    held.mockRestore();
    const kept = [record()!.depManifestFile!, `${LANE_ID}.meta.json`];
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([...kept, `${kept[0]}.writing`].sort());
    await poolFor([LANE_ID]).recoverAndMaintain();
    expect(fs.readdirSync(manifestsDir).sort()).toEqual(kept.sort());
  });

  // WINDOWS-GATE: only Windows refuses to remove a file that is open; verified green on native Windows.
  it.runIf(process.platform === "win32")("leaves no file behind that a virus scanner holds for a moment", async () => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const rmSync = fs.rmSync;
    const refusals = new Map<string, number>();
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      const file = String(target);
      const count = refusals.get(file) ?? 0;
      refusals.set(file, count + 1);
      if (path.dirname(file) === manifestsDir && count < 2) throw Object.assign(new Error("in use"), { code: count ? "EPERM" : "EBUSY" });
      rmSync(target, options);
    });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([record()!.depManifestFile!, `${LANE_ID}.meta.json`].sort());
  });

  it("keeps its manifest while the lane is there, also when it is replaced during a check", async () => {
    const { root, pool, poolFor, lane, record, manifestsDir } = await claimedLane();
    pool.endFreshHandoff(LANE_ID);
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const lstat = fs.promises.lstat;
    vi.spyOn(fs.promises, "lstat").mockImplementationOnce((async (...args: Parameters<typeof lstat>) => {
      await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
      return lstat(...args);
    }) as never);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall: { ignoreScripts: false } })).toBe(true);
    await poolFor([LANE_ID]).recoverAndMaintain();
    expect(fs.readdirSync(manifestsDir).sort()).toEqual([record()!.depManifestFile, `${LANE_ID}.meta.json`].sort());
    await tenMinutesLater(() => poolFor([]).recoverAndMaintain());
    expect(fs.readdirSync(manifestsDir)).toEqual([]);
  });

  it("is not used, nor given to the next lane, for a copy that has another lockfile in the manifest", async () => {
    const { pool, lane, record, recycle, manifestsDir } = await claimedLane();
    pool.endFreshHandoff(LANE_ID);
    const file = record()!.depManifestFile!;
    const manifest = JSON.parse(fs.readFileSync(path.join(manifestsDir, file), "utf8"));
    const npmInstall = { ignoreScripts: false };
    // Used first, so it isn't one to take away.
    for (const root of [WEB, "node_modules"]) expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, root, { npmInstall })).toBe(true);
    write(manifestsDir, file, { ...manifest, lockfileHashes: { ...manifest.lockfileHashes, "apps/web/package-lock.json": "other" } });
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall })).toBe(false);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, "node_modules", { npmInstall })).toBe(true);
    expect(await recycle()).toMatchObject({ recycled: true, depRoots: ["node_modules"] });
  });

  it("still lets an unused copy go that has another lockfile in the manifest", async () => {
    const { pool, lane, record, manifestsDir } = await claimedLane();
    pool.endFreshHandoff(LANE_ID);
    const file = record()!.depManifestFile!;
    write(manifestsDir, file, { ...JSON.parse(fs.readFileSync(path.join(manifestsDir, file), "utf8")), lockfileHashes: {} });
    await pool.dropUnusedInstallCopies(LANE_ID, lane);
    expect(fs.existsSync(path.join(lane, ...WEB.split("/")))).toBe(false);
    expect(record()).toMatchObject({ depRoots: [], unusedInstalls: [] });
  });

  it("is not used for a copy whose own lockfile is gone, nor for one that has another lockfile in the manifest", async () => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    const npmInstall = { ignoreScripts: false };
    const lockfile = path.join(lane, "apps", "web", "package-lock.json");
    const text = fs.readFileSync(lockfile);
    fs.rmSync(lockfile);
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall })).toBe(false);
    fs.writeFileSync(lockfile, text);
    const file = `${LANE_ID}.dep-manifest.json`;
    const manifest = JSON.parse(fs.readFileSync(path.join(manifestsDir, file), "utf8"));
    write(manifestsDir, file, { ...manifest, lockfileHashes: { ...manifest.lockfileHashes, "apps/web/package-lock.json": "other" } });
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(record()).toMatchObject({ depRoots: [DOCS, "node_modules"], verifiedInstalls: [{ path: "node_modules" }] });
  });

  it("has no copy that no lockfile speaks for", async () => {
    const { pool, lane, record, recycle } = await claimedLane();
    fs.rmSync(path.join(lane, "package-lock.json"));
    write(lane, "tools/node_modules/a/index.js", "a");
    write(lane, "docs/node_modules/a/index.js", "a");
    await pool.recordLaneDepManifest(LANE_ID, lane, ["tools/node_modules", DOCS]);
    expect(record()?.depRoots).toEqual([DOCS]);
    // The commit has a lockfile that this lane had deleted, so its spare starts without packages.
    expect(await recycle()).toMatchObject({ recycled: true, depRoots: [] });
  });

  it.each(["gone", "without the copy"])("still has an unused copy when the manifest is %s, and no install runs on top of it", async (what) => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    const file = path.join(manifestsDir, `${LANE_ID}.dep-manifest.json`);
    if (what === "gone") fs.rmSync(file);
    else fs.writeFileSync(file, JSON.stringify({ version: 1, roots: [], lockfileHashes: {}, entries: [] }));
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    pool.endFreshHandoff(LANE_ID);
    const drop = () => pool.dropUnusedInstallCopies(LANE_ID, lane, WEB);
    await expect(drop()).rejects.toThrow("or delete the folder, then run the lane's setup again");
    await pool.recordLaneDepManifest(LANE_ID, lane, [DOCS]);
    expect(record()).toMatchObject({ depRoots: [DOCS], verifiedInstalls: [] });
    expect(record()?.unusedInstalls?.sort()).toEqual([WEB, "node_modules"]);
    await expect(drop()).rejects.toThrow("or delete the folder, then run the lane's setup again");
    // What the message says to do helps.
    fs.rmSync(path.join(lane, ...WEB.split("/")), { recursive: true });
    await drop();
    expect(record()?.unusedInstalls).toEqual(["node_modules"]);
  });

  it.runIf(foldsCase(process.platform))("knows a folder by another spelling", async () => {
    const { pool, lane, record } = await claimedLane();
    const spelled = "apps/WEB/node_modules";
    const file = path.join(lane, ...WEB.split("/"), "a", "index.js");
    pool.endFreshHandoff(LANE_ID);
    // Copied over the spare's: it is the lane's own now, under one name.
    fs.writeFileSync(file, "copied");
    await pool.recordLaneDepManifest(LANE_ID, lane, [spelled, WEB]);
    expect(record()).toMatchObject({ depRoots: [spelled, "node_modules"], verifiedInstalls: [{ path: "node_modules" }], unusedInstalls: ["node_modules"] });
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB)).toBe(true);
    await pool.dropUnusedInstallCopies(LANE_ID, lane, "NODE_MODULES");
    await pool.dropUnusedInstallCopies(LANE_ID, lane);
    expect(fs.existsSync(path.join(lane, "node_modules"))).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("copied");
  });

  it.each([
    ["is damaged", false], ["is damaged", true], ["is held", true],
  ])("stays as it is when the saved manifest %s (copies already used: %s)", async (what, isUsed) => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    if (isUsed) for (const dir of [WEB, "node_modules"]) expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, dir, { npmInstall: { ignoreScripts: false } })).toBe(true);
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const before = record()!;
    expect(before.depRoots).toEqual([WEB, "node_modules"]);
    expect(before.unusedInstalls).toHaveLength(isUsed ? 0 : 2);
    expect(before.verifiedInstalls).toHaveLength(2);
    const files = fs.readdirSync(manifestsDir);
    const readFileSync = fs.readFileSync;
    if (what === "is damaged") write(manifestsDir, before.depManifestFile!, "{");
    else vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      if (String(args[0]).endsWith(before.depManifestFile!)) throw Object.assign(new Error("in use"), { code: "EBUSY" });
      return readFileSync(...args);
    }) as never);
    await expect(pool.recordLaneDepManifest(LANE_ID, lane, [DOCS])).rejects.toThrow("can't be read");
    expect(record()).toEqual(before);
    expect(fs.readdirSync(manifestsDir)).toEqual(files);
  });
});

it("nothing is used, moved or thrown for a lane whose record is damaged, and an install says how to go on", async () => {
  const { pool, lane, record, manifestsDir, recycle } = await claimedLane();
  const good = record()!;
  const install = { path: WEB, manager: "npm", ignoreScripts: false };
  write(pool.poolRoot, "escape.json", fs.readFileSync(path.join(manifestsDir, good.depManifestFile!), "utf8"));
  const damage: Record<string, unknown[]> = {
    worktreePath: ["", undefined],
    claimedFromSpare: ["false", 1, null],
    claimedAt: [[], 0, "", "yesterday"],
    depRoots: [undefined, ["../a"], ["C:/a"], ["a:b"]],
    lockfileHashes: [undefined],
    unusedInstalls: [["C:/a"]],
    verifiedInstalls: [[{ ...install, path: "../a" }], [{ ...install, manager: "other" }], [{ ...install, ignoreScripts: undefined }]],
    depManifestFile: ["../escape.json", "..\\escape.json", ".", "..", "C:escape.json"],
  };
  for (const [key, values] of Object.entries(damage)) for (const value of values) {
    write(manifestsDir, `${LANE_ID}.meta.json`, { ...good, [key]: value });
    expect({ key, value, record: record() }).toEqual({ key, value, record: null });
    expect(await pool.canReuseClaimedDepRoot(LANE_ID, lane, WEB, { npmInstall: { ignoreScripts: false } })).toBe(false);
    await expect(pool.dropUnusedInstallCopies(LANE_ID, lane, WEB)).rejects.toThrow("or delete the file, then run the lane's setup again");
  }
  expect(fs.existsSync(path.join(lane, ...WEB.split("/"), "a", "index.js"))).toBe(true);
  // One from before spares could stand in for installs, which has neither list, is good.
  const { verifiedInstalls: _verified, unusedInstalls: _unused, ...old } = good;
  write(manifestsDir, `${LANE_ID}.meta.json`, old);
  expect(record()).toEqual({ ...old, unusedInstalls: [] });
  write(manifestsDir, `${LANE_ID}.meta.json`, { ...good, depRoots: undefined });
  expect(await recycle()).toEqual({ recycled: false, reason: "no-provenance" });
});
