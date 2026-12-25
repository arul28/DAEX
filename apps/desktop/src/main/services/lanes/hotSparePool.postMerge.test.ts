import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLaneHotSparePool, type SpareDepRoot } from "./hotSparePool";
import { createLaneEnvironmentService } from "./laneEnvironmentService";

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

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** A lane from a spare with npm's packages in the root folder and in `apps/web`. The spare has none for `docs`. */
async function claimedLane() {
  const root = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=DAEX Test", "-c", "user.email=test@daex.dev", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  write(root, ".gitignore", ".ade/\nnode_modules/\n");
  const a = { version: "1.0.0", resolved: "https://r.test/a.tgz", integrity: "sha512-a" };
  for (const dir of ["", "apps/web/", "docs/"]) {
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
  const pool = createLaneHotSparePool({ projectRoot: root, worktreesDir, defaultBaseRef: "main", logger, getFreeDiskBytesFn: async () => null, defaultRacyWaitMs: 0 });
  const install = (dir: string): SpareDepRoot => ({ path: dir, npmInstall: { ignoreScripts: false } });
  expect(await pool.warmSpare({ depRootsToClone: [install("node_modules"), install(WEB)] })).toMatchObject({ warmed: true, depRoots: [WEB, "node_modules"] });
  const lane = { id: LANE_ID, name: "lane", branchRef: "daex/lane", worktreePath: path.join(worktreesDir, "lane") };
  expect(await pool.claimSpare({ laneId: lane.id, branchRef: lane.branchRef, startPoint: "main", targetWorktreePath: lane.worktreePath, branchPreexisted: false })).toMatchObject({ hit: true });
  const service = createLaneEnvironmentService({ projectRoot: root, adeDir: path.join(root, ".ade"), logger, broadcastEvent: () => {}, hotSparePool: pool });
  const record = () => pool.getLaneProvenance(LANE_ID);
  const recycle = () => {
    const trashPath = path.join(worktreesDir, ".lane.ade-deleting-12345678");
    fs.renameSync(lane.worktreePath, trashPath);
    fs.rmSync(path.join(root, ".git", "worktrees", "lane"), { recursive: true });
    return pool.recycleOrRemoveTrash({ laneId: LANE_ID, trashPath, fallbackRemove: () => {}, racyWaitMs: 0 });
  };
  return { root, pool, lane: lane.worktreePath, service, laneInfo: lane as never, events, record, recycle, manifestsDir: path.join(pool.poolRoot, "lane-manifests") };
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

  it("stays as it is when the saved manifest can't be read", async () => {
    const { root, pool, lane, record, manifestsDir } = await claimedLane();
    fs.cpSync(path.join(root, "docs", "node_modules"), path.join(lane, "docs", "node_modules"), { recursive: true });
    const before = record();
    write(manifestsDir, `${LANE_ID}.dep-manifest.json`, "{");
    await expect(pool.recordLaneDepManifest(LANE_ID, lane, [DOCS])).rejects.toThrow("can't be read");
    expect(record()).toEqual(before);
  });
});

it("nothing is used, moved or thrown for a lane whose record is damaged, and an install says how to go on", async () => {
  const { pool, lane, record, manifestsDir, recycle } = await claimedLane();
  const good = record()!;
  const install = { path: WEB, manager: "npm", ignoreScripts: false };
  write(pool.poolRoot, "escape.json", fs.readFileSync(path.join(manifestsDir, good.depManifestFile!), "utf8"));
  const damage: Record<string, unknown[]> = {
    worktreePath: ["", undefined],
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
