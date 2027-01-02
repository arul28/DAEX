import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { SNAPSHOT_DEPS, SNAPSHOT_INPUTS } from "../../../../../account-directory/src/cloud/snapshotDependencies";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { readRefShaViaFs } from "../git/gitHeadFs";
import { runGit } from "../git/git";
import { cloneEntryPreservingSymlinks, hasInstallLifecycleScripts, npmInstallMatchesLockfile } from "../lanes/hotSpareFs";
import type { Logger } from "../logging/logger";

type Group = {
  roots: Record<string, string>;
  links: Record<string, Record<string, string>>;
  record: string;
  omitted: string[];
  patterns: string[];
  workspaces: string[];
};
type Inventory = { files: Record<string, string>; groups: Record<string, Group>; lean: boolean; commit: string };
const stat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
const sha = (data: Buffer) => crypto.createHash("sha256").update(data).digest();

function directory(base: string, relative: string): string {
  let folder = base;
  if (!stat(folder)?.isDirectory()) throw new Error("Missing dependency parent");
  if (relative === ".") return folder;
  for (const part of relative.split("/")) {
    if (!part || /[:\\]/.test(part) || [".", "..", ".git", ".ade", ".daex", "node_modules"].includes(part.toLowerCase())) {
      throw new Error("Invalid dependency parent");
    }
    folder = path.join(folder, part);
    if (!stat(folder)?.isDirectory() || stat(path.join(folder, ".git"))) throw new Error("Unsafe dependency parent");
  }
  return folder;
}

// Only literal paths and one trailing /* are understood. Never treat an
// unrecognized pattern, nested repository or link as an empty workspace.
export function npmWorkspaceMembers(base: string, leanPatterns?: string[]): string[] | null {
  try {
    const file = path.join(base, "package.json");
    const info = stat(file);
    if (info && (!info.isFile() || info.size > 1024 * 1024)) return null;
    const workspaces = info ? JSON.parse(fs.readFileSync(file, "utf8")).workspaces : leanPatterns;
    if (workspaces === undefined) return [];
    const patterns = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
    if (!Array.isArray(patterns)) return null;
    const members = new Set<string>();
    for (const pattern of patterns) {
      if (typeof pattern !== "string" || pattern !== pattern.trim() || /[!{}?[\]\\]/.test(pattern) || path.posix.isAbsolute(pattern)
        || pattern.split("/").includes("..")) return null;
      const rel = path.posix.normalize(pattern).replace(/\/$/, "");
      const parent = path.posix.dirname(rel);
      if (parent.includes("*")) return null;
      let candidates = [rel];
      if (path.posix.basename(rel) === "*") {
        if (leanPatterns && !stat(path.join(base, parent))) continue;
        const entries = fs.readdirSync(directory(base, parent), { withFileTypes: true });
        if (entries.some((entry) => entry.isSymbolicLink())) return null;
        candidates = entries.filter((entry) => entry.isDirectory()).map((entry) => path.posix.join(parent, entry.name));
      } else if (rel.includes("*")) return null;
      for (const candidate of candidates) {
        if (leanPatterns && !stat(path.join(base, candidate))) continue;
        const manifest = stat(path.join(directory(base, candidate), "package.json"));
        if (!manifest) continue;
        if (!manifest.isFile()) return null;
        members.add(candidate);
      }
    }
    return [...members].sort();
  } catch {
    return null;
  }
}

function matchesMembers(worktree: string, name: string, group: Group, lean = false): boolean {
  if (lean && name !== "." && !stat(path.join(worktree, name))) return true;
  const members = npmWorkspaceMembers(directory(worktree, name), lean ? group.patterns : undefined);
  const expected = new Set(group.workspaces);
  return members !== null && (lean || members.length === group.workspaces.length) && members.every((member) => {
    const key = path.posix.join(name, member, "node_modules");
    return expected.has(member) && (Object.hasOwn(group.roots, key) || !stat(path.join(worktree, key)));
  });
}

// The inventory is authenticated by the server's snapshot fingerprint.
// Check disk bytes too, including ignored lockfiles and dirty worktrees.
function matches(base: string, { files }: Inventory, lean: boolean): boolean {
  for (const parent of new Set([".", ...Object.keys(files).map((key) => path.posix.dirname(key))])) {
    if (lean && parent !== "." && !stat(path.join(base, parent))) continue;
    const folder = directory(base, parent);
    for (const name of SNAPSHOT_INPUTS) {
      const file = path.join(folder, name);
      const expected = files[path.posix.join(parent, name)];
      const info = stat(file);
      if (!info && (!expected || (lean && parent !== "."))) continue;
      if (!expected || !info?.isFile() || info.size > 32 << 20) return false;
      const oid = crypto.createHash("sha1").update("blob " + info.size + "\0").update(fs.readFileSync(file)).digest("hex");
      if (oid !== expected) return false;
    }
  }
  return true;
}

// The disposable fork has already compared every file with the pinned
// archives and sealed the tree. At hydration verify the install record and
// package boundaries, including scopes, workspace links and bin shims.
// Never walk a package's payload or follow a link to inspect its target.
function matchesLayout(group: Group, roots: Map<string, string>): boolean {
  const record = path.join(roots.get("node_modules")!, ".package-lock.json");
  const info = stat(record);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 32 << 20) return false;
  const data = fs.readFileSync(record);
  if (sha(data).toString("hex") !== group.record) return false;

  const folders = new Map<string, Set<string>>();
  function expectEntry(file: string) {
    const parent = path.dirname(file);
    if (!folders.has(parent)) folders.set(parent, new Set());
    folders.get(parent)!.add(path.basename(file));
  }
  expectEntry(record);
  const members = new Set(group.workspaces);
  const packages = new Set<string>();
  for (const key of Object.keys(JSON.parse(data.toString("utf8")).packages)) {
    if (members.has(key)) continue;
    const parts = key.split("/");
    const index = parts.indexOf("node_modules");
    if (index < 0 || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) return false;
    const root = roots.get(parts.slice(0, index + 1).join("/"));
    if (!root) return false;
    let current = root;
    for (const part of parts.slice(index + 1)) {
      current = path.join(current, part);
      if (part !== "node_modules") expectEntry(current);
    }
    packages.add(current);
  }
  const links = new Map<string, string>();
  for (const [key, root] of roots) {
    if (!stat(root)?.isDirectory()) return false;
    for (const [name, target] of Object.entries(group.links[key]!)) {
      const file = path.join(root, name);
      links.set(file, target);
      expectEntry(file);
      if (path.basename(path.dirname(file)) === ".bin") expectEntry(path.dirname(file));
    }
  }
  for (const [folder, entries] of folders) {
    if (!stat(folder)?.isDirectory()) return false;
    const actual = fs.readdirSync(folder, { withFileTypes: true });
    if (actual.length !== entries.size) return false;
    for (const entry of actual) {
      if (!entries.has(entry.name)) return false;
      const file = path.join(folder, entry.name);
      const target = links.get(file);
      if (target !== undefined) {
        if (!entry.isSymbolicLink() || fs.readlinkSync(file) !== target) return false;
        if (path.basename(folder) === ".bin") {
          const binary = path.resolve(folder, target);
          const mode = stat(binary);
          if (!mode?.isFile() || !(mode.mode & 0o100) || !isAtOwnPlace(path.dirname(folder), binary)) return false;
        }
      } else if (file === record ? !entry.isFile() : !entry.isDirectory()) return false;
    }
  }
  // A new nested install can shadow hoisted packages without changing
  // the npm record. Check the boundary only, never package contents.
  for (const pkg of packages) {
    if (links.has(pkg)) continue;
    const nested = path.join(pkg, "node_modules");
    if (!folders.has(nested) && stat(nested)) return false;
  }
  return true;
}

async function originMatches(primary: string, inventory: Inventory, store: string, refresh: boolean): Promise<boolean> {
  if (await readRefShaViaFs(primary, "refs/remotes/origin/HEAD") === inventory.commit) {
    return matches(primary, inventory, inventory.lean);
  }
  const result = await runGit([
    "diff", "--quiet", "--no-ext-diff", "--no-textconv", inventory.commit, "refs/remotes/origin/HEAD", "--",
    ...SNAPSHOT_INPUTS.map((name) => ":(glob)**/" + name), ":(glob)**/node_modules/**",
  ], { cwd: primary, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }, timeoutMs: 10_000 });
  // Reclaim only an authenticated cache on confirmed upstream drift at
  // initial refresh. Never delete anything in the checkout or on Git errors.
  if (refresh && result.exitCode === 1 && isAtOwnPlace(primary, store)) {
    await fs.promises.rm(store, { recursive: true, force: true });
  }
  return result.exitCode === 0 && matches(primary, inventory, inventory.lean);
}

type SnapshotLogger = Pick<Logger, "warn" | "info">;
export async function snapshotDependencies(
  primary: string,
  worktree: string,
  fingerprint: string | null | undefined,
  action: "move" | "clone" | "refresh" | "reuse",
  logger: SnapshotLogger,
  requested?: string | ReadonlySet<string>,
  ignoreScripts = false,
): Promise<Map<string, string[]> | null> {
  if (!fingerprint) return null;
  const store = path.join(primary, ".git", SNAPSHOT_DEPS);
  const file = path.join(store, "inventory");
  // A later clone can fail after an earlier group has been published.
  // Managed setup still needs to record and revalidate every published root.
  const seeded = new Map<string, string[]>();
  try {
    const info = stat(file);
    if (!info?.isFile() || info.size > 32 << 20 || !isAtOwnPlace(primary, store)) return null;
    const raw = fs.readFileSync(file);
    if (sha(raw).toString("hex") !== fingerprint) return null;
    const inventory: Inventory = JSON.parse(raw.toString("utf8"));
    // Independent installs share the root and their own ancestors. Validate
    // requested groups together without re-reading unrelated sibling locks.
    if (requested !== undefined) {
      const names = typeof requested === "string" ? [requested] : [...requested];
      if (names.length === 0) return seeded;
      const dirs = new Set(["."]);
      for (const name of names) {
        const group = inventory.groups[name];
        if (!group) return null;
        dirs.add(name);
        for (const member of group.workspaces) dirs.add(path.posix.join(name, member));
        for (let dir = name; dir !== "."; dir = path.posix.dirname(dir)) dirs.add(dir);
      }
      inventory.files = Object.fromEntries(Object.entries(inventory.files).filter(([file]) => dirs.has(path.posix.dirname(file))));
    }
    if (!await originMatches(primary, inventory, store, action === "refresh")) return null;
    if (action === "refresh") return seeded;
    if (!matches(worktree, inventory, false)) return null;
    const trees = path.join(store, "trees");
    if (action === "clone") {
      const disk = await fs.promises.statfs(store);
      if (disk.bavail * disk.bsize < 512 * 1024 * 1024) return null;
    }
    for (const [name, group] of Object.entries(inventory.groups)) {
      if (typeof requested === "string" ? requested !== name : requested && !requested.has(name)) continue;
      const membershipMatches = () => matchesMembers(primary, name, group, inventory.lean)
        && matchesMembers(worktree, name, group);
      if (!membershipMatches()) continue;
      const target = directory(worktree, name);
      if (action === "reuse") {
        const installed = new Map<string, string>();
        for (const key of Object.keys(group.roots)) {
          const folder = path.join(directory(worktree, path.posix.dirname(key)), "node_modules");
          if (!isAtOwnPlace(worktree, folder)) return null;
          installed.set(path.posix.relative(name, key), folder);
        }
        if (matchesLayout(group, installed)) seeded.set(name, group.workspaces);
        continue;
      }
      const staging = action === "clone" ? fs.mkdtempSync(path.join(store, "clone-")) : null;
      const pending: { src: string; dest: string; parent: string }[] = [];
      const moved: typeof pending = [];
      try {
        const roots = new Map<string, string>();
        for (const key of Object.keys(group.roots)) {
          const parent = path.posix.dirname(key);
          const dest = path.join(directory(worktree, parent), "node_modules");
          if (stat(dest)) throw new Error("Already installed");
          let src = path.join(directory(trees, parent), "node_modules");
          if (!stat(src)?.isDirectory()) throw new Error("Missing install");
          if (staging) {
            const copy = path.join(staging, String(pending.length));
            if (!isAtOwnPlace(primary, staging) || !isAtOwnPlace(primary, src)) throw new Error("Install moved");
            if (process.platform === "linux") {
              // Keep the data transfer out of the brain. GNU cp preserves
              // relative links and fails if the volume cannot reflink.
              await promisify(execFile)("/bin/cp", ["-RP", "--reflink=always", "--preserve=mode", "--", src, copy],
                { cwd: staging, timeout: 30_000 });
            } else {
              await cloneEntryPreservingSymlinks(src, copy, { requireClone: true, stillInPlace: () => isAtOwnPlace(primary, staging) });
            }
            src = copy;
          }
          roots.set(path.posix.relative(name, key), src);
          pending.push({ src, dest, parent });
        }
        // The move path has no awaits between validating the inputs and
        // publishing all requested groups. Recheck after asynchronous copies.
        if (staging && (!await originMatches(primary, inventory, store, false)
          || !matches(worktree, inventory, false) || !membershipMatches())) return seeded.size ? seeded : null;
        if (!matchesLayout(group, roots)) continue;
        if (!ignoreScripts && hasInstallLifecycleScripts(target)) continue;
        if (!npmInstallMatchesLockfile(target, {
          ignoreScripts,
          verifiedWorkspaces: group.workspaces,
          omitted: new Set(group.omitted),
          installedDir: directory(trees, name),
        })) continue;
        // No awaits between publishing roots, and undo a partial group.
        for (const entry of pending) {
          directory(worktree, entry.parent);
          if (stat(entry.dest) || !isAtOwnPlace(primary, entry.src)) throw new Error("Install moved");
          fs.renameSync(entry.src, entry.dest);
          moved.push(entry);
        }
        seeded.set(name, group.workspaces);
      } catch {
        for (const { src, dest } of moved.reverse()) {
          try {
            fs.renameSync(dest, src);
          } catch (rollbackError) {
            logger.warn("lane_env_init.snapshot_dependencies_rollback_failed", {
              action,
              code: (rollbackError as NodeJS.ErrnoException | undefined)?.code ?? "unknown",
            });
          }
        }
        logger.info("lane_env_init.snapshot_dependencies_unavailable", { action });
      } finally {
        if (staging && isAtOwnPlace(primary, staging)) await fs.promises.rm(staging, { recursive: true, force: true });
      }
    }
    return seeded;
  } catch (error) {
    logger.warn("lane_env_init.snapshot_dependencies_failed", {
      action,
      code: (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown",
    });
    return seeded.size && action !== "reuse" ? seeded : null;
  }
}
