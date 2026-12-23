import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { MOVED_PROJECTS_FILE } from "../../../../account-directory/src/cloud/computerCommands";
import { openProjectHome, relocateProjectHome } from "./projectHome";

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
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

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
    const home = open();
    expect(settings(home)).toContain("mine.png");
    expect(fs.existsSync(path.join(root, ".ade", "local.yaml"))).toBe(true);

    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: later.png\n");
    expect(open()).toBe(home);
    expect(settings(home)).toContain("mine.png");
    expect(git(root, "status", "--porcelain", "--", ".ade/project-keys").toString()).toBe("");
  });

  it.each<[string, () => boolean]>([
    ["this computer never had the project", () => false],
    ["the repository brought the settings file", () => {
      git(root, "add", "-f", ".ade/local.yaml");
      return true;
    }],
    ["the repository brought the database", () => {
      git(root, "add", "-f", ".ade/ade.db");
      return true;
    }],
    ["the database names another folder", () => {
      const db = new (loadNodeSqlite().DatabaseSync)(path.join(root, ".ade", "ade.db"));
      db.exec("update projects set root_path = '/somewhere/else'");
      db.close();
      return true;
    }],
  ])("stay empty when %s", (_name, prepare) => {
    usedProject();
    const home = open(root, prepare());
    expect(settings(home)).toBeNull();
    // Nor does a file that arrives later.
    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: pulled.png\n");
    expect(settings(open())).toBeNull();
  });

  it("come over on a new cloud computer when the old one slept through the update", () => {
    usedProject();
    write(path.join(machineDir, "project-data", MOVED_PROJECTS_FILE), `/home/node/other\n${root}\n`);
    expect(settings(open(root, false))).toContain("mine.png");
  });

  it("do not go to another folder that takes the project's place", () => {
    usedProject();
    const home = open();
    const away = path.join(scratch, "away");
    fs.renameSync(root, away);
    fs.mkdirSync(root);
    git(root, "init", "-q");
    expect(settings(open())).toBeNull();
    // The first one still finds its own.
    expect(open(away, false)).toBe(home);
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
    open();
    expect(fs.readdirSync(outside)).toEqual([".gitignore"]);

    fs.unlinkSync(keys);
    fs.mkdirSync(keys);
    const linked = link(path.join(outside, ".gitignore"), path.join(keys, ".gitignore"), "file");
    const home = open();
    expect(fs.readdirSync(keys).sort()).toEqual([".gitignore", path.basename(home)]);
    if (linked) expect(fs.readFileSync(path.join(outside, ".gitignore"), "utf8")).toBe("kept");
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
    fs.renameSync(path.join(scratch, "unplugged"), root);
    expect(open()).toBe(home);

    const about = path.join(home, "project.json");
    fs.renameSync(about, `${about}.away`);
    fs.mkdirSync(about);
    expect(() => open()).toThrow();
    fs.rmdirSync(about);
    fs.renameSync(`${about}.away`, about);
    expect(open()).toBe(home);
  });

  it("wait for git's answer, then come over without undoing what was set meanwhile", () => {
    usedProject();
    const gitDir = path.join(root, ".git");
    fs.renameSync(gitDir, path.join(scratch, "git-away"));
    fs.writeFileSync(gitDir, "gitdir: /nowhere\n");
    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: mine.png\n  name: Mine\n");
    write(path.join(root, ".ade", "new-lane-settings.json"), '{"older":1,"both":1}');
    const home = open();
    expect(settings(home)).toBeNull();
    write(path.join(home, "local.yaml"), "version: 1\nproject:\n  iconPath: null\n");
    write(path.join(home, "new-lane-settings.json"), '{"both":2,"newer":2}');
    write(path.join(home, "account-settings-move.state.json"), '{"moved":2}');

    fs.rmSync(gitDir);
    fs.renameSync(path.join(scratch, "git-away"), gitDir);
    expect(open()).toBe(home);
    expect(settings(home)).toContain("iconPath: null");
    expect(settings(home)).toContain("Mine");
    expect(JSON.parse(fs.readFileSync(path.join(home, "new-lane-settings.json"), "utf8"))).toEqual({ older: 1, both: 2, newer: 2 });
    // The account has not seen the values that came late.
    expect(fs.existsSync(path.join(home, "account-settings-move.state.json"))).toBe(false);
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
