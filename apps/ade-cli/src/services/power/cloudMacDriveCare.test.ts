import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { execFileOverride } = vi.hoisted(() => ({
  execFileOverride: { current: null as ((...args: any[]) => unknown) | null },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (...args: unknown[]) =>
      (execFileOverride.current ?? (actual.execFile as (...forwarded: unknown[]) => unknown))(...args),
  };
});
import { createCloudMacDriveCare } from "./cloudMacDriveCare";

// A DAEX Cloud Mac's drive care removes download caches when the drive runs
// low. What it must never remove is the contract: a repository, DAEX's data, a
// cache that is a link into either, or a cache its tool uses right now.
describe("cloud Mac drive care", () => {
  const LOW = { type: 0, bsize: 4096, blocks: 5_000_000, bfree: 250_000, bavail: 250_000, files: 0, ffree: 0 };
  const realStatfs = fs.statfsSync;
  let root: string;
  let drive: string;
  let home: string;
  let adeHome: string;
  /** The process list each `ps` read returns, in order; the last one repeats. */
  let psReads: string[];
  const put = (file: string, body = "x") => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const link = (target: string, at: string) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
  };
  const plist = (workspace: string, lastUsed: Date) => `<?xml version="1.0"?><plist><dict><key>LastAccessedDate</key><date>${lastUsed.toISOString()}</date><key>WorkspacePath</key><string>${workspace}</string></dict></plist>`;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-mac-drive-care-")));
    drive = path.join(root, "drive");
    home = path.join(root, "home");
    adeHome = path.join(home, ".ade");
    const dd = path.join(drive, ".cache", "DerivedData", "ROOT");
    link(dd, path.join(home, "Library", "Developer", "Xcode", "DerivedData"));
    // The lane's repository, with an Xcode project built today and one whose project is gone.
    put(path.join(drive, "src", "app", "App.xcodeproj", "project.pbxproj"));
    put(path.join(drive, "src", "app", ".git", "objects", "ab", "cdef"));
    put(path.join(drive, "src", "app", "node_modules", "dep", "index.js"));
    put(path.join(drive, "src", "app", ".cache", "local.bin"));
    put(path.join(dd, "App-abc", "info.plist"), plist(path.join(drive, "src", "app", "App.xcodeproj"), new Date()));
    put(path.join(dd, "App-abc", "Build", "Products", "App.app"));
    put(path.join(dd, "App-abc", "Index.noindex", "DataStore", "v5"));
    put(path.join(dd, "App-abc", "SourcePackages", "checkouts", "pkg", ".git", "HEAD"));
    put(path.join(dd, "NoPlist-xyz", "SourcePackages", "checkouts", "pkg", ".git", "HEAD"));
    put(path.join(dd, "Gone-def", "info.plist"), plist(path.join(drive, "src", "gone", "Gone.xcodeproj"), new Date()));
    // A project whose path holds "&": Xcode's plist writes it "&amp;".
    put(path.join(drive, "src", "R&D", "Lab.xcodeproj", "project.pbxproj"));
    put(path.join(dd, "Lab-ghi", "info.plist"), plist(path.join(drive, "src", "R&amp;D", "Lab.xcodeproj"), new Date()));
    put(path.join(dd, "Lab-ghi", "Build", "Products", "Lab.app"));
    put(path.join(drive, ".cache", "DerivedData", "EARLIER", "Old-123", "Build", "x"));
    // DAEX's own data.
    put(path.join(drive, ".ade", "ade.db"));
    put(path.join(drive, ".daex", "home", ".claude", "settings.json"));
    // Caches: real ones, a named one NoMac keeps, links into the repository and into DAEX's data, one off the drive.
    put(path.join(drive, ".cache", "npm", "_cacache", "index-v5", "x"));
    link(path.join(drive, ".cache", "npm"), path.join(home, ".npm"));
    put(path.join(drive, ".cache", "CocoaPods", "Pods", "x"));
    put(path.join(drive, ".cache", "ms-playwright", "chromium", "x"));
    link(path.join(drive, "src", "app"), path.join(drive, ".cache", "Yarn"));
    link(path.join(drive, ".ade"), path.join(drive, ".cache", "swiftpm"));
    // A clone outside src (an agent made it) that a cache links to whole, a person's notes another links to,
    // and a clone inside the cache folder whose git folder a third links into.
    put(path.join(drive, "elsewhere", ".git", "HEAD"));
    put(path.join(drive, "elsewhere", "work.txt"));
    fs.rmSync(path.join(drive, ".cache", "Homebrew"), { recursive: true, force: true });
    link(path.join(drive, "elsewhere"), path.join(drive, ".cache", "Homebrew"));
    put(path.join(drive, "notes", "todo.txt"));
    link(path.join(drive, "notes"), path.join(drive, ".cache", "Carthage"));
    put(path.join(drive, ".cache", "clone", ".git", "objects", "12", "3456"));
    put(path.join(drive, ".cache", "clone", "work.txt"));
    link(path.join(drive, ".cache", "clone"), path.join(drive, ".cache", "pip"));
    link(path.join(drive, ".cache", "clone", ".git", "objects"), path.join(home, ".cargo", "registry", "cache"));
    link(drive, path.join(home, "drive"));
    put(path.join(drive, ".daex", "layout.sh"));
    vi.stubEnv("ADE_CLOUD_INSTANCE_ID", `mac${"a".repeat(32)}`);
    put(path.join(home, "Library", "Caches", "Homebrew", "x"));
    psReads = [""];
    vi.spyOn(fs, "statfsSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => (
      path.resolve(String(target)) === drive ? LOW : (realStatfs as (...args: unknown[]) => unknown)(target, ...rest)
    )) as typeof fs.statfsSync);
    execFileOverride.current = (file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
      if (file === "ps") callback(null, psReads.length > 1 ? psReads.shift()! : psReads[0]!);
      else callback(null, "");
      return new EventEmitter();
    };
  });
  afterEach(() => {
    execFileOverride.current = null;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const care = () => createCloudMacDriveCare({ drive, home, adeHome, env: { PATH: "" }, now: () => Date.now() });

  it.each([
    ["the repository's project", "drive/src/app/App.xcodeproj/project.pbxproj"],
    ["the repository's git objects", "drive/src/app/.git/objects/ab/cdef"],
    ["the lane's node_modules", "drive/src/app/node_modules/dep/index.js"],
    ["a repository's own .cache", "drive/src/app/.cache/local.bin"],
    ["DAEX's database", "drive/.ade/ade.db"],
    ["a package checkout's git in the build data in use", "drive/.cache/DerivedData/ROOT/App-abc/SourcePackages/checkouts/pkg/.git/HEAD"],
    ["a package checkout's git in a project folder with no plist", "drive/.cache/DerivedData/ROOT/NoPlist-xyz/SourcePackages/checkouts/pkg/.git/HEAD"],
    ["DAEX's agent settings", "drive/.daex/home/.claude/settings.json"],
    ["a cache NoMac keeps that is not on the list", "drive/.cache/ms-playwright/chromium/x"],
    ["a cache off the drive", "home/Library/Caches/Homebrew/x"],
    ["a clone outside src that a cache links to", "drive/elsewhere/work.txt"],
    ["a person's folder that a cache links to", "drive/notes/todo.txt"],
    ["git objects inside a cache folder that a cache links into", "drive/.cache/clone/.git/objects/12/3456"],
    ["a clone inside the cache folder that a cache links to whole", "drive/.cache/clone/work.txt"],
  ])("a very low drive's care, stage B included, keeps %s", async (_name, kept) => {
    const before = fs.readFileSync(path.join(root, kept), "utf8");

    const report = await care().check([]);

    expect(report?.stage).toBe("B");
    expect(fs.readFileSync(path.join(root, kept), "utf8")).toBe(before);
  });

  // The build data of the projects in use goes only below 10% free (stage B); a project used today keeps it in stage A.
  it.each<[string, number, string, boolean]>([
    ["12% free keeps the build of a project used today", 600_000, "drive/.cache/DerivedData/ROOT/App-abc/Build/Products/App.app", true],
    ["12% free keeps the build of a project whose path holds &", 600_000, "drive/.cache/DerivedData/ROOT/Lab-ghi/Build/Products/Lab.app", true],
    ["5% free removes the build of a project used today", 250_000, "drive/.cache/DerivedData/ROOT/App-abc/Build/Products/App.app", false],
  ])("%s", async (_name, bavail, relative, kept) => {
    vi.mocked(fs.statfsSync).mockReturnValue({ ...LOW, bavail, bfree: bavail } as never);

    const report = await care().check([]);

    expect({ stage: report?.stage, kept: fs.existsSync(path.join(root, relative)) }).toEqual({ stage: kept ? "A" : "B", kept });
    expect(fs.existsSync(path.join(drive, "src", "app", "App.xcodeproj", "project.pbxproj"))).toBe(true);
  });

  it("a low drive's care removes the download caches and old Xcode data, and keeps a cache that links into the repository or DAEX's data", async () => {
    const report = await care().check([]);

    const exists = (relative: string) => fs.existsSync(path.join(root, relative));
    expect({
      goneProject: exists("drive/.cache/DerivedData/ROOT/Gone-def"),
      earlierSession: exists("drive/.cache/DerivedData/EARLIER"),
      index: exists("drive/.cache/DerivedData/ROOT/App-abc/Index.noindex/DataStore/v5"),
      npm: exists("drive/.cache/npm/_cacache"),
      cocoapods: exists("drive/.cache/CocoaPods/Pods"),
      cocoapodsFolder: exists("drive/.cache/CocoaPods"),
      linkedIntoRepo: exists("drive/.cache/Yarn/node_modules/dep/index.js"),
      linkedIntoAde: exists("drive/.cache/swiftpm/ade.db"),
      linkedIntoGit: exists("drive/.cache/clone/.git/objects/12/3456"),
      trashLeft: fs.readdirSync(path.join(drive, ".daex-drive-care-trash")).length,
    }).toEqual({
      goneProject: false, earlierSession: false, index: false, npm: false, cocoapods: false, cocoapodsFolder: true,
      linkedIntoRepo: true, linkedIntoAde: true, linkedIntoGit: true, trashLeft: 0,
    });
    expect(JSON.parse(fs.readFileSync(path.join(adeHome, "cloud", "mac-drive-care.json"), "utf8")).stage).toBe(report?.stage);
  });

  // The list is read before each cache: a build that starts after the first cache keeps the caches it uses.
  it.each<[string, string[], { index: boolean; npm: boolean }]>([
    ["nothing runs", [""], { index: false, npm: false }],
    ["xcodebuild runs", ["/usr/bin/xcodebuild -scheme App build"], { index: true, npm: false }],
    ["npm starts after the Xcode caches went", ["", "", "node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci"], { index: false, npm: true }],
    // NoMac's job runner and agents carry tool names in their arguments: only what runs counts.
    ["a node process only names xcodebuild and npm", ["/usr/local/nomac/node/bin/node /usr/local/nomac/job.js bash -lc 'xcodebuild build && npm ci'"], { index: false, npm: false }],
  ])("a tool's caches wait while it runs: %s", async (_name, reads, kept) => {
    psReads = [...reads];

    const report = await care().check([]);

    expect({
      index: fs.existsSync(path.join(drive, ".cache", "DerivedData", "ROOT", "App-abc", "Index.noindex", "DataStore", "v5")),
      npm: fs.existsSync(path.join(drive, ".cache", "npm", "_cacache")),
    }).toEqual(kept);
    expect(report?.items.filter((item) => "skipped" in item).map((item) => item.id)).toEqual([
      ...(kept.index ? ["xcode_old_build_data", "xcode_index"] : []),
      ...(kept.npm ? ["npm"] : []),
      ...(kept.index ? ["xcode_build_data"] : []),
    ]);
  });

  // The process list again before each folder: a build that starts between two folders keeps the rest.
  it("a build that starts between two Xcode folders keeps the folders after it", async () => {
    psReads = ["", "/usr/bin/xcodebuild -scheme App build"];

    const report = await care().check([]);

    expect({
      earlier: fs.existsSync(path.join(drive, ".cache", "DerivedData", "EARLIER")),
      goneProject: fs.existsSync(path.join(drive, ".cache", "DerivedData", "ROOT", "Gone-def")),
    }).toEqual({ earlier: false, goneProject: true });
    expect(report?.items.find((item) => item.id === "xcode_old_build_data" && "skipped" in item)).toMatchObject({ skipped: "in_use", by: "xcodebuild" });
  });

  const xcodeRoot = () => path.join(home, "Library", "Developer", "Xcode", "DerivedData");
  const freeShare = (share: number) => {
    vi.mocked(fs.statfsSync).mockImplementation(((target: fs.PathLike) => {
      const bavail = path.resolve(String(target)) === drive ? LOW.blocks * share : LOW.blocks;
      return { ...LOW, bavail, bfree: bavail };
    }) as typeof fs.statfsSync);
  };

  it("under 20% free, unused projects go oldest first until 25% is free, never the one used last, and the caches stay", async () => {
    const dd = path.join(drive, ".cache", "DerivedData", "ROOT");
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000);
    fs.rmSync(path.join(drive, ".cache", "DerivedData", "EARLIER"), { recursive: true });
    for (const name of fs.readdirSync(dd)) fs.rmSync(path.join(dd, name), { recursive: true });
    for (const [name, days] of [["Newest", 5], ["Middle", 6], ["Oldest", 7]] as const) {
      put(path.join(dd, name, "info.plist"), plist(path.join(drive, "src", "app", "App.xcodeproj"), daysAgo(days)));
      fs.utimesSync(path.join(dd, name), daysAgo(days), daysAgo(days));
    }
    // Each project holds 4% of the drive.
    vi.mocked(fs.statfsSync).mockImplementation(((target: fs.PathLike) => {
      const bavail = path.resolve(String(target)) === drive ? LOW.blocks * (0.18 + 0.04 * (3 - fs.readdirSync(dd).length)) : LOW.blocks;
      return { ...LOW, bavail, bfree: bavail };
    }) as typeof fs.statfsSync);

    const report = await care().check([]);

    expect(fs.readdirSync(dd)).toEqual(["Newest"]);
    expect(report).toMatchObject({ stage: "trim" });
    expect(report?.overflow).toBeUndefined();
    expect(fs.existsSync(path.join(drive, ".cache", "npm", "_cacache"))).toBe(true);
  });

  it("overflowMissingBuildData is skipped while xcodebuild is running", async () => {
    // No other Xcode data on the drive: the links are all that is left for the running build.
    fs.rmSync(path.join(drive, ".cache", "DerivedData"), { recursive: true });
    const lane = path.join(drive, "src", "app", ".daex", "cache", "ios-simulator", "DerivedData");
    put(path.join(lane, "SourcePackages", "checkouts", "Pkg", "Package.swift"));
    freeShare(0.05);
    psReads = ["/usr/bin/xcodebuild -scheme App build"];

    const report = await care().check([]);

    expect(report?.overflow).toBe(true);
    expect(fs.lstatSync(path.join(lane, "Build"), { throwIfNoEntry: false })).toBeUndefined();
    // Counted as held, so the next run comes in 10 minutes, not an hour.
    expect(report?.items.filter((item) => "skipped" in item)).toEqual([expect.objectContaining({ id: "xcode_overflow", skipped: "in_use", by: "xcodebuild" })]);
  });

  // `.ade` is a link to `.daex` in most repositories: one folder, not two.
  it("under 20% free, DAEX's own old build folders go, and the one used last stays through a linked data folder", async () => {
    fs.rmSync(path.join(drive, ".cache", "DerivedData"), { recursive: true });
    const cache = path.join(drive, "src", "app", ".daex", "cache");
    link(path.join(drive, "src", "app", ".daex"), path.join(drive, "src", "app", ".ade"));
    const folders = ["ios-simulator/DerivedData", "ios-simulator/ReleaseDerivedData", "ios-simulator/ExpoDerivedData/apps/mobile", "ios-unsigned-ipa/DerivedData-0a1b"];
    for (const [index, folder] of folders.entries()) {
      put(path.join(cache, folder, "Build", "x"));
      const usedAt = new Date(Date.now() - (index + 2) * 24 * 60 * 60_000);
      for (const at of [path.join(cache, folder, "Build"), path.join(cache, folder)]) fs.utimesSync(at, usedAt, usedAt);
    }
    freeShare(0.18);

    await care().check([]);

    expect(folders.filter((folder) => fs.existsSync(path.join(cache, folder, "Build", "x")))).toEqual(["ios-simulator/DerivedData"]);
  });

  // Old enough to go, but not DAEX's: each is reached only through a link.
  it("a very low drive's care never follows a linked build folder, worktree or scratch folder", async () => {
    const old = new Date(Date.now() - 9 * 24 * 60 * 60_000);
    const theirs = ["drive/.cache/shared/Build/x", "drive/.cache/tree/.daex/cache/ios-simulator/DerivedData/Build/x", "elsewhere/DerivedData.new/x"];
    for (const file of theirs) {
      put(path.join(root, file));
      for (let at = path.join(root, file); at !== root && at !== drive; at = path.dirname(at)) fs.utimesSync(at, old, old);
    }
    const data = path.join(drive, "src", "app", ".daex");
    link(path.join(drive, ".cache", "shared"), path.join(data, "cache", "ios-simulator", "ReleaseDerivedData"));
    fs.mkdirSync(path.join(drive, ".cache", "trees"));
    fs.renameSync(path.join(drive, ".cache", "tree"), path.join(drive, ".cache", "trees", "lane"));
    link(path.join(drive, ".cache", "trees"), path.join(data, "worktrees"));
    link(path.join(root, "elsewhere"), path.join(home, ".daex-scratch"));
    freeShare(0.05);

    await care().check([]);

    expect(theirs.map((file) => fs.existsSync(path.join(root, file.replace(".cache/tree/", ".cache/trees/lane/"))))).toEqual([true, true, true]);
  });

  // The overflow: a new project's build data is off the drive, and a project on the drive still builds in its own folder.
  it.each<[string, string[], string[], string]>([
    ["a trim that freed too little", [], [""], "trim"],
    ["a build that holds the build data", [], ["/usr/bin/xcodebuild -scheme App build"], "trim"],
    ["a setup that keeps a run away", ["setup"], [""], "none"],
  ])("under 20%% free, new Xcode build data leaves the drive after %s", async (_name, reasons, reads, stage) => {
    freeShare(0.18);
    psReads = reads;

    const report = await care().check(reasons);

    put(path.join(xcodeRoot(), "New-1", "Build", "x"));
    put(path.join(xcodeRoot(), "App-abc", "Build", "again"));
    const dd = path.join(drive, ".cache", "DerivedData", "ROOT");
    expect({
      stage: report?.stage ?? "none",
      newOnDrive: fs.existsSync(path.join(dd, "New-1")),
      oldOnDrive: fs.existsSync(path.join(dd, "App-abc", "Build", "again")),
      npm: fs.existsSync(path.join(drive, ".cache", "npm", "_cacache")),
    }).toEqual({ stage, newOnDrive: false, oldOnDrive: true, npm: true });
  });

  it("a very low drive builds the projects again off the drive, and a later run keeps the drive's own root", async () => {
    const lane = path.join(drive, "src", "app", ".daex", "cache", "ios-simulator", "DerivedData");
    put(path.join(lane, "Build", "Products", "App.app", "bin"));
    put(path.join(lane, "SourcePackages", "checkouts", "Pkg", "Package.swift"));
    freeShare(0.05);
    await care().check([]);

    const dd = path.join(drive, ".cache", "DerivedData", "ROOT");
    const offDrive = (folder: string) => !fs.realpathSync(folder).startsWith(`${drive}${path.sep}`);
    expect([path.join(xcodeRoot(), "App-abc", "Build"), path.join(lane, "Build")].map(offDrive)).toEqual([true, true]);
    expect(fs.realpathSync(path.join(lane, "SourcePackages"))).toBe(path.join(lane, "SourcePackages"));
    // The next session's start removes exactly these.
    expect(fs.readFileSync(path.join(drive, ".daex", "scratch-links"), "utf8").split("\n"))
      .toEqual(expect.arrayContaining([path.join(dd, "App-abc", "Build"), path.join(lane, "Build")]));

    fs.rmSync(path.join(adeHome, "cloud", "mac-drive-care.json"));
    await care().check([]);
    expect(fs.existsSync(path.join(dd, "App-abc", "SourcePackages", "checkouts", "pkg", ".git", "HEAD"))).toBe(true);
  });

  it("a drive that needs its caches removed doesn't wait out the hour after a trim", async () => {
    freeShare(0.18);
    const drive1 = care();
    await drive1.check([]);
    expect(drive1.check([])).toBeNull();
    freeShare(0.12);

    expect((await drive1.check([]))?.stage).toBe("A");
  });

  it("a trash that is a link is never followed", async () => {
    link(path.join(drive, "src"), path.join(drive, ".daex-drive-care-trash"));

    await care().check([]);

    expect(fs.existsSync(path.join(drive, "src", "app", "App.xcodeproj", "project.pbxproj"))).toBe(true);
    expect(fs.lstatSync(path.join(drive, ".daex-drive-care-trash")).isSymbolicLink()).toBe(false);
  });

  it("with no Xcode link, no DerivedData root counts as an earlier session's", async () => {
    fs.unlinkSync(path.join(home, "Library", "Developer", "Xcode", "DerivedData"));

    await care().check([]);

    expect({
      current: fs.existsSync(path.join(drive, ".cache", "DerivedData", "ROOT", "App-abc", "Build")),
      earlier: fs.existsSync(path.join(drive, ".cache", "DerivedData", "EARLIER")),
    }).toEqual({ current: true, earlier: true });
  });

  it("stage B cleans DAEX per-worktree ios-simulator DerivedData while keeping SourcePackages and repo sources", async () => {
    vi.mocked(fs.statfsSync).mockReturnValue({ ...LOW, bavail: 400_000, bfree: 400_000 } as never);
    const dd = path.join(drive, "src", "app", ".daex", "worktrees", "lane-1", ".daex", "cache", "ios-simulator", "DerivedData");
    put(path.join(dd, "Build", "Products", "App.app", "bin"));
    put(path.join(dd, "SourcePackages", "checkouts", "Pkg", "Package.swift"));

    const report = await care().check([]);

    expect(report?.stage).toBe("B");
    expect(fs.existsSync(path.join(dd, "Build", "Products"))).toBe(false);
    expect(fs.existsSync(path.join(dd, "SourcePackages", "checkouts", "Pkg", "Package.swift"))).toBe(true);
    expect(fs.existsSync(path.join(drive, "src", "app", "App.xcodeproj", "project.pbxproj"))).toBe(true);
  });

  it.each<[string, string[], boolean, { minutesAgo: number; held: boolean } | null]>([
    ["a drive with room", [], false, null],
    ["a setup in progress", ["setup"], false, null],
    ["a low drive", ["chat"], true, null],
    // The last run, from its report on the drive (a restart keeps it): an hour apart, or 10 minutes after one a running tool held.
    ["a low drive 11 minutes after a run that left nothing", ["chat"], false, { minutesAgo: 11, held: false }],
    ["a low drive 11 minutes after a run a running tool held", ["chat"], true, { minutesAgo: 11, held: true }],
    ["a low drive 9 minutes after a run a running tool held", ["chat"], false, { minutesAgo: 9, held: true }],
  ])("a check starts a run only on a low drive with no setup, when due: %s", async (name, reasons, runs, last) => {
    if (name === "a drive with room") vi.mocked(fs.statfsSync).mockReturnValue({ ...LOW, bavail: 4_000_000, bfree: 4_000_000 } as never);
    if (last) {
      fs.mkdirSync(path.join(adeHome, "cloud"), { recursive: true });
      fs.writeFileSync(path.join(adeHome, "cloud", "mac-drive-care.json"), JSON.stringify({
        v: 1, stage: "A", at: Date.now() - last.minutesAgo * 60_000, totalBytes: 1, freeBefore: 0, freeAfter: 0,
        items: last.held ? [{ id: "xcode_index", label: "Xcode index data", skipped: "in_use", by: "Xcode" }] : [],
      }));
    }

    const started = care().check(reasons);

    expect(started != null).toBe(runs);
    await started;
  });
});
