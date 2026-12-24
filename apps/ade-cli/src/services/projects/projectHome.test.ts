import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { TIMER_NOTES_COMPLETE_FILE } from "../../../../desktop/src/main/services/chat/timersStartedHere";
import { MOVED_PROJECTS_FILE } from "../../../../account-directory/src/cloud/computerCommands";
import { findProjectHome, openProjectHome, relocateProjectHome } from "./projectHome";

// Upgrade and safety contract: settings an older DAEX kept in a project come
// over once, and a file that came with a repository never becomes a setting.

let scratch: string;
let machineDir: string;
let root: string;

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-project-home-")));
  machineDir = path.join(scratch, "home");
  root = path.join(scratch, "app");
  fs.mkdirSync(machineDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** A project an older DAEX used at `root`: a checkout, its database and its own settings, none of them committed. */
function usedProject(): void {
  fs.mkdirSync(root);
  git(root, "init", "-q");
  write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: mine.png\n");
  const db = new (loadNodeSqlite().DatabaseSync)(path.join(root, ".ade", "ade.db"));
  db.exec("create table projects (id text, root_path text, last_opened_at text)");
  db.prepare("insert into projects values ('p', ?, '2026-01-01')").run(root);
  db.close();
}

const open = (at = root, known = true, home = machineDir) => openProjectHome(at, { known, machineDir: home });
/** The timers of its chats run on here; with this file, those without a note wait for Resume. */
const takesTimers = (dir: string) => !fs.existsSync(path.join(dir, TIMER_NOTES_COMPLETE_FILE));
const settings = (dir: string) => {
  try {
    return fs.readFileSync(path.join(dir, "local.yaml"), "utf8");
  } catch {
    return null;
  }
};

describe("a project's settings in DAEX's home", () => {
  it("come over once from the project folder, and the old file stays for an older DAEX", () => {
    usedProject();
    // That DAEX took these over already; the person removed some since.
    write(path.join(root, ".ade", "ade.yaml"), "version: 1\nbrowser:\n  linkOpenMode: external\n");
    write(path.join(root, ".ade", "ade-yaml-imported"), "a hash\n");
    const home = open();
    expect(settings(home)).toContain("mine.png");
    expect(fs.existsSync(path.join(home, "ade.yaml"))).toBe(false);
    expect(takesTimers(home)).toBe(true);
    expect(fs.existsSync(path.join(root, ".ade", "local.yaml"))).toBe(true);

    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: later.png\n");
    expect(open()).toBe(home);
    expect(settings(home)).toContain("mine.png");
    expect(git(root, "status", "--porcelain", "--", ".ade/project-keys").toString()).toBe("");
  });

  it.each<[string, () => boolean]>([
    ["is new on this computer", () => false],
    ["is another folder in the place of one the list names", () => {
      fs.rmSync(path.join(root, ".ade", "ade.db"));
      return true;
    }],
  ])("stay empty when the project %s", (_name, prepare) => {
    usedProject();
    const home = open(root, prepare());
    expect(settings(home)).toBeNull();
    expect(takesTimers(home)).toBe(false);
    // Nor does a file that arrives later.
    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: pulled.png\n");
    expect(settings(open())).toBeNull();
  });

  it("come over on a new cloud computer when the old one slept through the update", () => {
    usedProject();
    write(path.join(machineDir, "project-data", MOVED_PROJECTS_FILE), `/home/node/other\n${root}\n`);
    const home = open(root, false);
    expect(settings(home)).toContain("mine.png");
    expect(takesTimers(home)).toBe(true);
  });

  it.each([
    ["", true, (_home: string) => {}],
    [", also where the file system cannot identify a folder", false, (home: string) => {
      const about = path.join(home, "project.json");
      write(about, JSON.stringify({ ...JSON.parse(fs.readFileSync(about, "utf8")), folder: null }));
    }],
  ])("do not go to another folder that takes the project's place%s", (_name, identified, forget) => {
    usedProject();
    const home = open();
    forget(home);
    expect(open()).toBe(home);
    forget(home);
    const away = path.join(scratch, "away");
    fs.renameSync(root, away);
    fs.mkdirSync(root);
    git(root, "init", "-q");
    // Also not before it is opened, as for the icon in the project list.
    expect(findProjectHome(root, machineDir)).toBeNull();
    expect(settings(open())).toBeNull();
    // The first one still finds its own.
    const first = open(away, false);
    expect(settings(first)).toContain("mine.png");
    if (identified) expect(first).toBe(home);
  });

  it("leave a mark in the project without writing through a link that is there", () => {
    usedProject();
    const outside = path.join(scratch, "outside");
    write(path.join(outside, ".gitignore"), "kept");
    const link = (target: string, at: string, type: "dir" | "file") => {
      try {
        fs.symlinkSync(target, at, type === "dir" && process.platform === "win32" ? "junction" : type);
        return true;
      } catch {
        // Windows: a link to a file needs a right the test may not have.
        return false;
      }
    };
    const keys = path.join(root, ".ade", "project-keys");
    link(outside, keys, "dir");
    const unmarked = open();
    expect(fs.readdirSync(outside)).toEqual([".gitignore"]);
    // Without the mark, the place alone names the project where the file system cannot.
    write(path.join(unmarked, "project.json"), JSON.stringify({ root, folder: null, marked: false }));
    expect(open()).toBe(unmarked);

    fs.unlinkSync(keys);
    fs.mkdirSync(keys);
    const linked = link(path.join(outside, ".gitignore"), path.join(keys, ".gitignore"), "file");
    const home = open();
    expect(fs.readdirSync(keys).sort()).toEqual([".gitignore", path.basename(home)]);
    if (linked) expect(fs.readFileSync(path.join(outside, ".gitignore"), "utf8")).toBe("kept");
  });

  it("do not go to a project whose data folder is a link to another project's", () => {
    usedProject();
    const home = open();
    const keys = path.join(root, ".ade", "project-keys");
    const left = fs.readdirSync(keys).sort();
    const other = path.join(scratch, "other");
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(root, ".ade"), path.join(other, ".daex"), process.platform === "win32" ? "junction" : "dir");
    const linked = open(other, false);
    expect(linked).not.toBe(home);
    expect(settings(linked)).toBeNull();
    expect(open(other, false)).toBe(linked);
    expect(fs.readdirSync(keys).sort()).toEqual(left);
    expect(open()).toBe(home);
  });

  it("follow a renamed folder, and a copied folder starts with its own copy of them", () => {
    usedProject();
    const home = open();
    const renamed = path.join(scratch, "renamed");
    fs.renameSync(root, renamed);
    expect(open(renamed, false)).toBe(home);

    fs.cpSync(renamed, root, { recursive: true });
    const copy = open(root, false);
    expect(copy).not.toBe(home);
    expect(settings(copy)).toContain("mine.png");
    write(path.join(copy, "local.yaml"), "version: 1\n");
    expect(settings(open(renamed))).toContain("mine.png");
    expect(open(root)).toBe(copy);

    const moved = path.join(scratch, "elsewhere", "app");
    fs.mkdirSync(path.dirname(moved));
    fs.cpSync(renamed, moved, { recursive: true });
    fs.rmSync(renamed, { recursive: true });
    relocateProjectHome([renamed], moved, machineDir);
    expect(open(moved)).toBe(home);
  });

  it("are not replaced by empty ones while the project's drive is away or DAEX's home cannot be read", () => {
    usedProject();
    const home = open();
    fs.renameSync(root, path.join(scratch, "unplugged"));
    expect(() => open()).toThrow();
    expect(findProjectHome(root, machineDir)).toBe(home);
    fs.renameSync(path.join(scratch, "unplugged"), root);
    expect(open()).toBe(home);

    const about = path.join(home, "project.json");
    fs.renameSync(about, `${about}.away`);
    fs.mkdirSync(about);
    expect(() => open()).toThrow();
    fs.rmdirSync(about);
    fs.renameSync(`${about}.away`, about);
    // The folder is known by its place too, where the key in it is gone.
    fs.rmSync(path.join(root, ".ade", "project-keys"), { recursive: true });
    expect(open()).toBe(home);

    // A damaged file is written again, and the settings stay.
    const said = fs.readFileSync(about, "utf8");
    write(about, "\0\0");
    expect(open(root, false)).toBe(home);
    expect(fs.readFileSync(about, "utf8")).toBe(said);
  });

  it("are in one folder when a second process stops its wait for a slow first one", () => {
    usedProject();
    const makeDir = fs.mkdirSync;
    let second: string | null = null;
    vi.spyOn(fs, "mkdirSync").mockImplementation(((dir: string, options: fs.MakeDirectoryOptions) => {
      const made = makeDir(dir, options);
      if (second === null && /[0-9a-f]{32}$/.test(dir)) {
        second = "";
        // The first one has the lock and is slow: for the second one the time of the wait is over.
        let time = 0;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => (time += 60_000));
        second = open();
        clock.mockRestore();
        fs.appendFileSync(path.join(second, "local.yaml"), "  displayName: saved\n");
      }
      return made;
    }) as typeof fs.mkdirSync);

    const first = open();
    expect(first).toBe(second);
    expect(settings(first)).toContain("saved");
    expect(fs.readdirSync(path.dirname(first)).filter((name) => /^[0-9a-f]{32}$/.test(name))).toHaveLength(1);
  });

  it("are separate for two DAEX homes that open one folder", () => {
    usedProject();
    const other = path.join(scratch, "other-home");
    const [mine, theirs] = [open(), open(root, true, other)];
    expect(settings(mine)).toContain("mine.png");
    expect(settings(theirs)).toBe(settings(mine));
    expect(open()).toBe(mine);
    expect(open(root, true, other)).toBe(theirs);
  });
});
