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
function usedProject(origin = "https://github.com/acme/app.git"): void {
  fs.mkdirSync(root);
  git(root, "init", "-q");
  git(root, "remote", "add", "origin", origin);
  write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: mine.png\n");
  const db = new (loadNodeSqlite().DatabaseSync)(path.join(root, ".ade", "ade.db"));
  db.exec("create table projects (id text, root_path text, last_opened_at text)");
  db.prepare("insert into projects values ('p', ?, '2026-01-01')").run(root);
  db.close();
}

const known = { gitOriginUrl: "https://github.com/acme/app.git" };
const open = (at = root, record: { gitOriginUrl?: string | null } | null = known, home = machineDir) =>
  openProjectHome(at, { known: record, machineDir: home });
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

  it.each<[string, () => { gitOriginUrl: string } | null]>([
    ["this computer never had the project", () => null],
    ["the repository brought the settings file", () => {
      git(root, "add", "-f", ".ade/local.yaml");
      return known;
    }],
    ["the repository brought the database", () => {
      git(root, "add", "-f", ".ade/ade.db");
      return known;
    }],
    ["the database names another folder", () => {
      const db = new (loadNodeSqlite().DatabaseSync)(path.join(root, ".ade", "ade.db"));
      db.exec("update projects set root_path = '/somewhere/else'");
      db.close();
      return known;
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
    expect(settings(open(root, null))).toContain("mine.png");
  });

  it("belong to the repository at a path, not to the path", () => {
    usedProject();
    const home = open();
    const replaceWith = (origin: string) => {
      fs.renameSync(root, path.join(scratch, `old-${origin.length}-${Date.now()}`));
      fs.mkdirSync(root);
      git(root, "init", "-q");
      git(root, "remote", "add", "origin", origin);
    };
    replaceWith("https://github.com/acme/app.git");
    expect(open()).toBe(home);
    replaceWith("https://github.com/other/thing.git");
    expect(settings(open())).toBeNull();
  });

  it("follow a renamed folder, and a copied folder starts with its own copy of them", () => {
    usedProject();
    const home = open();
    const renamed = path.join(scratch, "renamed");
    fs.renameSync(root, renamed);
    expect(open(renamed, null)).toBe(home);

    fs.cpSync(renamed, root, { recursive: true });
    const copy = open(root, null);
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

  it("are not replaced by empty ones while the project's drive is away", () => {
    usedProject();
    const home = open();
    fs.renameSync(root, path.join(scratch, "unplugged"));
    expect(() => open()).toThrow();
    fs.renameSync(path.join(scratch, "unplugged"), root);
    expect(open()).toBe(home);
  });

  it("wait for git's answer, then come over without undoing what was set meanwhile", () => {
    usedProject();
    const gitDir = path.join(root, ".git");
    fs.renameSync(gitDir, path.join(scratch, "git-away"));
    fs.writeFileSync(gitDir, "gitdir: /nowhere\n");
    write(path.join(root, ".ade", "local.yaml"), "version: 1\nproject:\n  iconPath: mine.png\n  name: Mine\n");
    const home = open();
    expect(settings(home)).toBeNull();
    write(path.join(home, "local.yaml"), "version: 1\nproject:\n  iconPath: newer.png\n");

    fs.rmSync(gitDir);
    fs.renameSync(path.join(scratch, "git-away"), gitDir);
    expect(open()).toBe(home);
    expect(settings(home)).toContain("newer.png");
    expect(settings(home)).toContain("Mine");
  });

  it("are separate for two DAEX homes that open one folder", () => {
    usedProject();
    const other = path.join(scratch, "other-home");
    const [mine, theirs] = [open(), open(root, known, other)];
    expect([settings(mine), settings(theirs)]).toEqual([settings(mine), settings(mine)]);
    expect(open()).toBe(mine);
    expect(open(root, known, other)).toBe(theirs);
  });
});
