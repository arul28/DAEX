import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Also imported by both Vitest configs, before any test modules or fixtures.
// A temp project under a lane can register as the real parent checkout.
const temp = os.tmpdir();
if (!path.isAbsolute(temp)) throw new Error("Use an absolute TMPDIR, TEMP or TMP outside all projects.");
const root = fs.realpathSync.native(temp);
if (!fs.statSync(root).isDirectory() || root === path.parse(root).root) {
  throw new Error(`Unsafe test temp directory: ${root}`);
}
// Windows normally puts Temp under the user profile. The database in the
// home directory belongs to DAEX itself. Git and worktree markers still count.
const profile = os.homedir();
const home = fs.existsSync(profile) ? fs.realpathSync.native(profile) : null;
for (let dir = root; ; dir = path.dirname(dir)) {
  const parent = path.dirname(dir);
  const isProfileAncestor = dir === home && dir !== root;
  if (
    fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false }) ||
    [".ade", ".daex"].some((name) =>
      (!isProfileAncestor && fs.existsSync(path.join(dir, name, "ade.db"))) ||
      (path.basename(dir).toLowerCase() === "worktrees" && path.basename(parent).toLowerCase() === name))
  ) {
    throw new Error(`Tests refused: ${root} is inside a project or worktree. Set TMPDIR (Windows: TEMP and TMP) outside all projects.`);
  }
  if (dir === parent) break;
}
