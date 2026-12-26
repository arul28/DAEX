import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { findLinkedLaneWorktreeRoot, isRegisteredLinkedLanePath, linkedWorktreeParentRoot, readLinkedWorktreeParentRoot, verifiedWorktreeParentRoot } from "./projectRoots";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (file: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...values: unknown[]): void };
    close(): void;
  };
};

const roots: string[] = [];

function makeLinkedWorktree(options: { ownDatabase?: boolean; registered?: boolean; absolutePointers?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linked-worktree-"));
  roots.push(root);
  const parent = path.join(root, "repository");
  const worktree = path.join(root, "repo-worktrees", "feature");
  const nested = path.join(worktree, "apps", "ade-cli");
  const admin = path.join(parent, ".git", "worktrees", "feature");
  const parentAde = path.join(parent, ".ade");

  fs.mkdirSync(path.join(parent, ".git"), { recursive: true });
  fs.mkdirSync(path.join(parentAde), { recursive: true });
  fs.mkdirSync(admin, { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(worktree, ".ade"), { recursive: true });
  const gitdirPointer = options.absolutePointers ? admin : path.relative(worktree, admin);
  const worktreeGitFile = path.join(worktree, ".git");
  const backPointer = options.absolutePointers ? worktreeGitFile : path.relative(admin, worktreeGitFile);
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitdirPointer}\n`);
  fs.writeFileSync(path.join(admin, "gitdir"), `${backPointer}\n`);

  const db = new DatabaseSync(path.join(parentAde, "ade.db"));
  db.exec("create table lanes (worktree_path text, attached_root_path text, archived_at text)");
  if (options.registered) {
    db.prepare("insert into lanes (worktree_path, attached_root_path, archived_at) values (?, null, null)")
      .run(worktree);
  }
  db.close();

  if (options.ownDatabase) {
    fs.writeFileSync(path.join(worktree, ".ade", "ade.db"), "standalone project database");
  }

  return { parent, worktree, nested };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

describe("linked lane project roots", () => {
  it("resolves a registered sibling worktree to its parent project", () => {
    const fixture = makeLinkedWorktree({ ownDatabase: true, registered: true, absolutePointers: true });

    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toEqual({
      projectRoot: fs.realpathSync.native(fixture.parent),
      workspaceRoot: fs.realpathSync.native(fixture.worktree),
    });
    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(true);
  });

  it("uses the parent for a linked checkout without its own ADE database", () => {
    const fixture = makeLinkedWorktree();

    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toEqual({
      projectRoot: fs.realpathSync.native(fixture.parent),
      workspaceRoot: fs.realpathSync.native(fixture.worktree),
    });
    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(false);
  });

  it("keeps an unregistered linked checkout with its own database as a separate project", () => {
    const fixture = makeLinkedWorktree({ ownDatabase: true });

    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toBeNull();
    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(false);
  });

  it("rejects a checkout whose Git metadata does not point back to its worktree", () => {
    const fixture = makeLinkedWorktree({ registered: true });
    const admin = path.join(fixture.parent, ".git", "worktrees", "feature");
    fs.writeFileSync(path.join(admin, "gitdir"), path.join(fixture.parent, ".git"));

    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toBeNull();
    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(false);
  });

  // Every folder and file here is the attacker's, so the back-pointer matches.
  // Believed, commands run in it would act in the victim's project.
  it("rejects a commondir that claims a repository its admin folder is not in", async () => {
    const victim = makeLinkedWorktree().parent;
    const evil = path.join(path.dirname(victim), "evil");
    const admin = path.join(evil, "meta", "worktrees", "x");
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(evil, ".git"), `gitdir: ${admin}\n`);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(evil, ".git")}\n`);
    fs.writeFileSync(path.join(admin, "commondir"), `${path.join(victim, ".git")}\n`);

    expect(verifiedWorktreeParentRoot(evil)).toBeNull();
    expect(findLinkedLaneWorktreeRoot(evil)).toBeNull();
    expect(await readLinkedWorktreeParentRoot(evil)).toBeUndefined();
  });

  it("says a worktree replaced by a plain folder is none, and nothing of a folder that is gone", async () => {
    const { parent, worktree } = makeLinkedWorktree();
    expect(await readLinkedWorktreeParentRoot(worktree)).toBe(fs.realpathSync.native(parent));

    fs.rmSync(path.join(worktree, ".git"));
    expect(await readLinkedWorktreeParentRoot(worktree)).toBeNull();
    // An unplugged drive reads the same, and must not clear what is known of it.
    fs.rmSync(worktree, { recursive: true });
    expect(await readLinkedWorktreeParentRoot(worktree)).toBeUndefined();
  });

  // With the main checkout on an unplugged drive only the `.git` file can be
  // read. Taken for a clone, the folder would run commands and be published.
  it.each<[string, (root: string) => string, ((root: string) => string) | null]>([
    ["a worktree of a main checkout that is not there", (root) => path.join(root, "drive", "app", ".git", "worktrees", "feature"), (root) => path.join(root, "drive", "app")],
    ["the same through a relative pointer", () => "../drive/app/.git/worktrees/feature", (root) => path.join(root, "drive", "app")],
    ["the same through a relative Windows pointer", () => "..\\drive\\app\\.git\\worktrees\\feature", (root) => path.join(root, "drive", "app")],
    ["a worktree Git for Windows made on another drive", () => "Q:/app/.git/worktrees/feature", () => "Q:\\app"],
    ["a worktree of a bare repository, which has no main checkout", () => "../app.git/worktrees/feature", null],
    ["a submodule", () => "../drive/app/.git/modules/feature", null],
  ])("reads the pointer alone of %s", async (_label, pointer, main) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-worktree-pointer-"));
    roots.push(root);
    const folder = path.join(root, "feature");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, ".git"), `gitdir: ${pointer(root)}\n`);
    expect(linkedWorktreeParentRoot(folder)).toBe(main?.(root) ?? null);
    expect(await readLinkedWorktreeParentRoot(folder) ?? null).toBe(main?.(root) ?? null);
    // A pointer alone proves nothing to a caller that acts in the main checkout.
    expect(verifiedWorktreeParentRoot(folder)).toBeNull();
  });

  it("sees newly registered lanes immediately when ade.db changes within the same tick", () => {
    const fixture = makeLinkedWorktree({ ownDatabase: true, registered: false, absolutePointers: true });
    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(false);
    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toBeNull();

    const db = new DatabaseSync(path.join(fixture.parent, ".ade", "ade.db"));
    db.prepare("insert into lanes (worktree_path, attached_root_path, archived_at) values (?, null, null)")
      .run(fixture.worktree);
    db.close();

    expect(isRegisteredLinkedLanePath(fixture.nested)).toBe(true);
    expect(findLinkedLaneWorktreeRoot(fixture.nested)).toEqual({
      projectRoot: fs.realpathSync.native(fixture.parent),
      workspaceRoot: fs.realpathSync.native(fixture.worktree),
    });
  });
});
