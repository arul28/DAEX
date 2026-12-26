import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "./git";
import { copyGitIndex } from "./privateIndex";

/**
 * A folder's files as one git tree: what is committed with its staged,
 * unstaged and untracked work on top, minus ignored files. The folder and its
 * index are never written: the snapshot is built in a temporary index.
 */
export async function snapshotFolderTree(fromPath: string): Promise<string> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-folder-snapshot-"));
  try {
    const indexPathResult = await runGit(["rev-parse", "--git-path", "index"], { cwd: fromPath, timeoutMs: 10_000 });
    const tmpIndex = path.join(tmpDir, "index");
    if (indexPathResult.exitCode !== 0) {
      throw new Error(indexPathResult.stderr.trim() || "Couldn't find the folder's git index.");
    }
    // Start from the folder's real index. Only a folder with no index yet may
    // start empty: an empty index would turn ignored-but-tracked files into
    // deletions in the copy.
    const indexPath = path.resolve(fromPath, indexPathResult.stdout.trim());
    try {
      copyGitIndex(indexPath, tmpIndex);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new Error(`Couldn't read the folder's git index. ${error instanceof Error ? error.message : String(error)}`.trim());
      }
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    // A personal `core.safecrlf` must not refuse a file ADE only snapshots.
    const add = await runGit(["-c", "core.safecrlf=false", "-c", "core.sparseCheckout=false", "add", "-A"], { cwd: fromPath, timeoutMs: 120_000, env });
    if (add.exitCode !== 0) throw new Error(add.stderr.trim() || "Couldn't read the uncommitted changes.");
    const tree = await runGit(["write-tree"], { cwd: fromPath, timeoutMs: 60_000, env });
    const treeSha = tree.exitCode === 0 ? tree.stdout.trim() : "";
    if (!treeSha) throw new Error(tree.stderr.trim() || "Couldn't snapshot the uncommitted changes.");
    return treeSha;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
