import fs from "node:fs";
import nodePath from "node:path";
import type { AgentChatGetTurnFileDiffArgs, AgentChatTurnFileDiff } from "../../../shared/types";
import { appendDiffTruncationNotice, blobTextAsCheckedOut, gitShowText, gitShowTwoTexts, MAX_DIFF_SIDE_TEXT_BYTES } from "../diffs/diffService";
import { isPathInside } from "../shared/pathCompare";

type DiffSide = {
  exists: boolean;
  text: string;
  isTruncated?: boolean;
  isBinary?: boolean;
};

// Keep the turn response independent of the blob reader's size and cache metadata.
function turnSide({ exists, text, isTruncated, isBinary }: DiffSide): DiffSide {
  return { exists, text, ...(isTruncated ? { isTruncated } : {}), ...(isBinary ? { isBinary } : {}) };
}

/**
 * One turn's before/after for one file.
 *
 * The single implementation on purpose: the local `ipcMain` handler and the
 * `chat.getTurnFileDiff` runtime action serve the same renderer call (preload
 * prefers the action and falls back to IPC), so two copies meant the fallback
 * kept rendering the pre-fix diff long after the action was fixed.
 */
export async function getTurnFileDiffFromGit(
  projectRoot: string,
  arg: AgentChatGetTurnFileDiffArgs,
): Promise<AgentChatTurnFileDiff> {
  const lang = arg.filePath.split(".").pop() ?? undefined;
  /**
   * The working-tree copy, for the side a commit cannot supply.
   *
   * A turn that changed files without committing reports the same sha on both
   * sides, and `git show <sha>:<path>` then returns the file as it was BEFORE
   * the turn for both sides — a diff of a file against itself, which renders as
   * "no changes" on a file the summary just listed as changed. The modified
   * side of an uncommitted turn is the file on disk, so that is what we read.
   */
  const readWorktreeSide = async (filePath: string): Promise<DiffSide> => {
    const absolute = nodePath.resolve(projectRoot, filePath);
    // A path that escapes the project is not a file this turn touched; the
    // commit side is already confined by git, so the worktree side must be too.
    if (!isPathInside(absolute, projectRoot)) return { exists: false, text: "" };
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(absolute);
    } catch {
      // Deleted (or never created) in the working tree: an absent modified side
      // is exactly how a deletion renders.
      return { exists: false, text: "" };
    }
    if (buf.includes(0)) return { exists: true, text: "", isBinary: true };
    if (buf.length <= MAX_DIFF_SIDE_TEXT_BYTES) return { exists: true, text: buf.toString("utf8") };
    return {
      exists: true,
      text: appendDiffTruncationNotice(buf.subarray(0, MAX_DIFF_SIDE_TEXT_BYTES).toString("utf8")),
      isTruncated: true,
    };
  };

  const uncommitted = arg.afterSha === arg.beforeSha;
  const original = `${arg.beforeSha}:${arg.filePath}`;
  const [origResult, modResult] = uncommitted
    ? await Promise.all([
        gitShowText(projectRoot, original, MAX_DIFF_SIDE_TEXT_BYTES),
        readWorktreeSide(arg.filePath),
      ])
    : await gitShowTwoTexts(projectRoot, original, `${arg.afterSha}:${arg.filePath}`, MAX_DIFF_SIDE_TEXT_BYTES);
  // A file on disk against a commit: its line endings as the checkout writes them.
  if (uncommitted) origResult.text = await blobTextAsCheckedOut(projectRoot, arg.filePath, origResult.text, modResult.text);
  return {
    path: arg.filePath,
    mode: "commit",
    ...(lang ? { language: lang } : {}),
    original: turnSide(origResult),
    modified: turnSide(modResult),
    ...(origResult.isBinary || modResult.isBinary ? { isBinary: true } : {}),
  };
}
